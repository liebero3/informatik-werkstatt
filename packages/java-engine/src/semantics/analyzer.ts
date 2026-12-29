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
  diagCyclicTypeParameter,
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
  diagOverloadUnsure,
  diagMisplacedWildcard,
  diagNoClassAsBound,
  diagPrivateMember,
  diagStaticFieldInEnum,
  diagStringEqualityWarning,
  diagSuperWithoutBody,
  diagTypeArgumentCount,
  diagTypeMismatch,
  diagTypeParameterAsClass,
  diagTypeParameterInStatic,
  diagUnknownLabel,
  diagUnresolvedSymbol,
  diagUnsupportedJavaClass,
  diagUnsupportedSyntax,
  diagCharInsteadOfString,
  diagRenamedNrwMethod,
  diagUnsupportedJavaMethod,
  diagStaticMethodOnObject,
  diagUnsupportedJavaOverload,
  diagGenericArray,
  diagInnerClassInStatic,
  diagStaticMemberOfGeneric,
  diagNotCreatable,
  diagNotIterable,
  diagOutsideOfBound,
  diagMisplacedVarargs,
  diagUncheckableType,
  diagWrongInheritance,
  diagWrongValueCount,
  createSemanticDiagnostic,
  diagFunctionProblem,
  diagNotEffectivelyFinal,
  diagFieldWithoutValue,
  diagNoValueYet,
  type ExceptionProblem,
  type FunctionProblem,
  type OverridingProblem,
} from "./diagnostics.js";
import { findCaptureProblems, findEarlyFields } from "./captured-variables.js";
import { FunctionalInterfaces, type FunctionSignature } from "./functional-interfaces.js";
import {
  isStatementExpression,
  lambdaBody,
  lambdaParameters,
  parseGeneratedExpression,
  parseGeneratedType,
  returnStatements,
  type GeneratedCode,
} from "./function-syntax.js";
import {
  isJavaApiClass,
  isJavaApiMethod,
  javaVariants,
  nrwNameForJavaMethod,
  primitiveTypeForWrapper,
  simpleNameOfJavaClass,
} from "./java-api.js";
import {
  catchTypeNodes,
  CheckedExceptionRules,
  commonThrows,
  containsThrow,
  isClassLiteralOfAssertThrows,
  type MethodOverride,
} from "./checked-exceptions.js";
import {
  displayThrowableName,
  getThrowablesSource,
  isJavaThrowable,
  qualifiedLibraryName,
  qualifiedThrowableName,
  THROWABLES_URI,
  throwableClassName,
  usesExceptions,
} from "./java-throwables.js";
import { parseFile } from "./library-files.js";
import { ConstantExpressions, type ConstantValue } from "./constant-expressions.js";
import { Attempts, type Attempt } from "./attempts.js";
import { CONSTANT_RANGES, findLibraryConstant } from "./constants.js";
import { commonSuperType, inferTypeArgs, type InferredTypes, type ThrownTypeParams, type TypeHierarchy } from "./inference.js";
import { hasQuestion, isUnsureBetween, isVagueType, onlyKnownOf, otherViewsOf, sharedViews, withoutQuestions } from "./other-views.js";
import {
  getLibraryInterfaces,
  INTERFACES_URI,
  isImplementableInterface,
  isJavaInterface,
  isLibraryInterface,
  type JavaInterfaceName,
} from "./java-interfaces.js";
import { calledConstructor, findDeclarationProblems, findFieldsWithoutValue, findSealedProblems, findSwitchProblems, findVarProblem, isOwnName, type CodeLookup } from "./structure-rules.js";
import { hasBody, MethodResolver, withTypeParamsOf, type Member } from "./method-resolution.js";
import {
  binaryNumericPromotion,
  canCast,
  isAssignable,
  isAssignableStrict,
  isDeclaredUnknown,
  isUnbounded,
  isBooleanType,
  isCharArrayType,
  isErrorType,
  isOpenFunction,
  isIntegralType,
  isNumberClass,
  isNumericType,
  isParamsMoreSpecific,
  erasedType,
  canReplaceReturnType,
  hasFixedType,
  isReferenceType,
  isStringType,
  isSubtypeOf,
  classNamesOf,
  isClassItself,
  isVoidType,
  isNumberType,
  isWrapperType,
  makeArrayType,
  makeClassType,
  mentionsTypeParam,
  outerParamCount,
  settledType,
  captureOf,
  choicesOf,
  substituteTypeParams,
  boxedType,
  describePlace,
  describeType,
  sameType,
  unboxedType,
  typeOfVar,
  withFixedUnknowns,
  upperBound,
  numberClassNamed,
  usableType,
  withoutCaptures,
  withoutResult,
  TYPE_BOOLEAN,
  TYPE_BYTE,
  TYPE_CHAR,
  TYPE_SHORT,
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
  allTypesOf,
  withInterfaces,
  typeWithMembersOf,
  typeToString,
  unaryNumericPromotion,
  TYPE_NUMBER,
  WRAPPER_TYPES,
  type BoundedParam,
  type ClassType,
  type CallResult,
  type OtherView,
  type OpenCallType,
  type FunctionType,
  type JavaType,
  type OuterClass,
  type TypeRelations,
  type Wildcard,
} from "./types.js";
import { findDeclaredTypeName, findDeclaredTypes, isTypeDeclaration } from "./declared-types.js";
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
  /** Types named behind `throws`, type parameters included. */
  readonly throws?: readonly JavaType[];
  /** The last parameter is written like `int... values`. */
  readonly isVarargs?: boolean;
}

export interface TypeParamSymbol {
  readonly name: string;
  /** Unlike the name, no other type parameter of the program has it. */
  readonly key: string;
  /** The class values of this type are treated as, `Object` without `extends`. */
  readonly boundName: string;
  /** The type of its values. */
  readonly type: ClassType;
  /** The type behind `extends`. */
  readonly bound: JavaType;
}

export type SyntheticMethodKind =
  | { readonly kind: "record_accessor"; readonly componentName: string }
  | { readonly kind: "record_equals" }
  | { readonly kind: "record_hashCode" }
  | { readonly kind: "record_toString" }
  | { readonly kind: "enum_name" }
  | { readonly kind: "enum_ordinal" }
  | { readonly kind: "enum_toString" }
  | { readonly kind: "enum_compareTo" }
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
  "Byte",
  "Short",
  "Integer",
  "Long",
  "Double",
  "Character",
  "Boolean",
  "Number",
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

/** Whether the type of `any()` with `<T> T any()`, or of one of the values of `c ? any() : 5`, follows only from the place. */
function isOpenEverywhere(type: JavaType): boolean {
  return (
    choicesOf(type)?.some(isOpenEverywhere) ??
    (type.kind === "class" && type.openness === "unknown" && type.typeArgs === undefined)
  );
}

/**
 * `Function<?, Integer>` for a parameter `Function<? super T, Integer>` while nothing is known about
 * `T`: a call that gives any such function fits. Just `T` stays as it is.
 */
function withoutGuesses(param: JavaType, guessed: ReadonlySet<string>): JavaType {
  if (param.kind === "array") return makeArrayType(withoutGuesses(param.element, guessed));
  if (param.kind !== "class" || param.typeArgs === undefined) return param;
  const typeArgs = param.typeArgs.map((arg): JavaType => {
    if (!mentionsTypeParam(arg, guessed)) return arg;
    const isLimit = arg.kind === "wildcard" && !arg.isLower && arg.bound !== null && !(arg.bound.kind === "class" && arg.bound.typeParam !== undefined);
    return isLimit ? { ...arg, bound: withoutGuesses(arg.bound!, guessed) } : { kind: "wildcard", bound: null, isLower: false };
  });
  return makeClassType(param.name, typeArgs, param.typeParam);
}

/** `ArrayList<? super Dog>` */
function takesLess(type: JavaType): boolean {
  return type.kind === "class" && type.typeArgs?.some((arg) => arg.kind === "wildcard" && arg.isLower) === true;
}

function resultOf(type: JavaType): CallResult | null {
  return ((type.kind === "class" || type.kind === "array") && type.result) || null;
}

/** The type of a call that finds its types by its arguments. */
function withResult({ returnType, result }: Pick<InstantiatedCall, "returnType" | "result">): JavaType {
  return (returnType.kind === "class" || returnType.kind === "array") && result !== null ? { ...returnType, result } : returnType;
}

/** Makes `+` put texts together. A `T extends String` does not (JLS §15.18.1). */
function isText(type: JavaType): boolean {
  return isStringType(type) && type.kind === "class" && type.typeParam === undefined;
}

/** Types that need no declaration, neither in the program nor in the library. */
const BUILTIN_TYPES: ReadonlySet<string> = new Set([
  ...BUILTIN_CLASSES,
  // `System.in` next to an own class `InputStream`
  "java.io.InputStream",
]);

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
  /** Type parameters of the method itself, as in `<T> T first(T[] values)`. */
  readonly typeParams?: readonly TypeParamSymbol[];
  readonly annotations: readonly string[];
  readonly syntheticKind?: SyntheticMethodKind;
  readonly uri: FileUri;
  readonly nodeId: number;
  readonly span: TextSpan;
  readonly bodyNode: SyntaxNode | null;
  /** Types named behind `throws`, type parameters included. */
  readonly throws?: readonly JavaType[];
  /** The last parameter is written like `int... values`. */
  readonly isVarargs?: boolean;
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
  /** Its own ones, then those of the classes in `outer`, in the order of `ClassType.typeArgs`. */
  readonly allTypeParams: readonly TypeParamSymbol[];
  /** The generic classes to whose objects its objects belong (JLS §8.1.3). */
  readonly outer?: readonly OuterClass[];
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
  | "Byte.parseByte"
  | "Short.parseShort"
  | "Integer.parseInt"
  | "Long.parseLong"
  | "Boolean.parseBoolean"
  | "Number.intValue"
  | "Number.longValue"
  | "Number.doubleValue"
  | "Number.byteValue"
  | "Number.shortValue"
  | "Character.charValue"
  | "Boolean.booleanValue"
  /** `valueOf(5)`, `valueOf("5")`, `toString(5)`, `compare(5, 6)` and `x.compareTo(y)` of all wrapper classes. */
  | "Wrapper.valueOf"
  | "Wrapper.parse"
  | "Wrapper.toString"
  | "Wrapper.compare"
  | "Wrapper.sum"
  | "Wrapper.compareTo"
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
  | "OideInternal.throwUnsupportedOperation"
  | "OideInternal.throwConcurrentModification"
  | "OideInternal.throwNoSuchElement"
  | "OideInternal.throwIllegalState"
  | "OideInternal.requireNonNull"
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

/** The arguments from number `from` on go into a new array, as for `int... values`. */
export interface PackedArguments {
  readonly from: number;
  readonly arrayType: JavaType;
}

/** What a lambda expression or method reference does when the method of its interface is called. */
export interface FunctionSymbol {
  /** The interface it becomes an object of. */
  readonly interfaceType: ClassType;
  readonly method: MethodSymbol;
  /** What the method takes and gives for this interface type. */
  readonly methodParams: readonly JavaType[];
  readonly returnType: JavaType;
  /** What the method announces for this interface type. */
  readonly throws: readonly JavaType[];
  /** Variables of the body, one for each parameter. */
  readonly params: readonly LocalVarSymbol[];
  /** A block or an expression. For a method reference a generated call, in the file `uri` of its own. */
  readonly body: SyntaxNode;
  readonly uri: FileUri;
  readonly isLambda: boolean;
  /** The object in front of `::`. Its value is looked up once, when the method reference is reached. */
  readonly receiver?: { readonly node: SyntaxNode; readonly symbol: LocalVarSymbol };
}

export type ResolvedSymbol =
  | { readonly kind: "local"; readonly symbol: LocalVarSymbol }
  | { readonly kind: "function"; readonly symbol: FunctionSymbol }
  | { readonly kind: "field"; readonly symbol: FieldSymbol }
  | { readonly kind: "static_const"; readonly name: string; readonly type: JavaType; readonly value: number | bigint }
  | { readonly kind: "array_length" }
  | {
      readonly kind: "method";
      readonly symbol: MethodSymbol;
      readonly isSuperCall: boolean;
      readonly packed?: PackedArguments;
    }
  /** `for (x : object)` with the methods it calls. */
  | {
      readonly kind: "iteration";
      readonly iterator: MethodSymbol;
      readonly hasNext: MethodSymbol;
      readonly next: MethodSymbol;
      readonly elementType: JavaType;
    }
  | { readonly kind: "builtin_call"; readonly builtin: BuiltinCallKind; readonly argTypes: readonly JavaType[]; readonly returnType: JavaType }
  | { readonly kind: "constructor"; readonly symbol: ConstructorSymbol; readonly packed?: PackedArguments }
  | {
      /** `assertThrows(IOException.class, ...)`; `isExact`: no subclasses. */
      readonly kind: "assert_throws";
      readonly expected: string;
      readonly isExact: boolean;
      readonly run: MethodSymbol;
      readonly fail: MethodSymbol;
    }
  | {
      readonly kind: "ctor_chain";
      readonly kindName: "this" | "super";
      readonly symbol: ConstructorSymbol | null;
      readonly packed?: PackedArguments;
    }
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
  /** The program contains `Comparable`, `Iterable` and the other interfaces of the library. */
  readonly hasInterfaces: boolean;
  readonly relations: TypeRelations;
  /** Class an argument needs for this call, by node key: a `String` for `value` in `names.add(value)`. */
  readonly argumentPlaces: ReadonlyMap<string, JavaType>;
  /**
   * The program uses raw types or casts nobody can check, so an object may be of another class than
   * its type says (JLS §4.12.2).
   */
  /** Class name of a library interface in this program. */
  interfaceName(name: JavaInterfaceName): string;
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

/** The last parameter or component of this method, constructor or record is written like `int... values`. */
function isVarargsDeclaration(node: SyntaxNode): boolean {
  const list = findDirectChild(node, SyntaxKind.ParameterList) ?? findDirectChild(node, SyntaxKind.RecordHeader);
  const last = list?.children().findLast((c) => c.kind === SyntaxKind.Parameter || c.kind === SyntaxKind.RecordComponent);
  return last !== undefined && findDirectToken(last, TokenKind.Ellipsis) !== null;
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
    return this.lookup(name) !== null || this.isBeingDeclared(name);
  }

  /** Variable of this scope whose start value is being checked: `int x = ...;` */
  private declaring: string | null = null;

  /** `name` means a variable that gets its first value from the code checked right now. */
  isBeingDeclared(name: string): boolean {
    let cur: LexicalScope | null = this;
    while (cur !== null && !cur.vars.has(name)) {
      if (cur.declaring === name) return true;
      cur = cur.parent;
    }
    return false;
  }

  whileDeclaring<T>(name: string, check: () => T): T {
    this.declaring = name;
    try {
      return check();
    } finally {
      this.declaring = null;
    }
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
const TYPE_BYTE_ARRAY = makeArrayType(TYPE_BYTE);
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
  round: [
    { builtin: "Math.round", params: [TYPE_LONG], returnType: TYPE_INT },
    { builtin: "Math.round", params: [TYPE_DOUBLE], returnType: TYPE_LONG },
  ],
  sin: [{ builtin: "Math.sin", params: [TYPE_DOUBLE], returnType: TYPE_DOUBLE }],
  cos: [{ builtin: "Math.cos", params: [TYPE_DOUBLE], returnType: TYPE_DOUBLE }],
  random: [{ builtin: "Math.random", params: [], returnType: TYPE_DOUBLE }],
};

/** `x.intValue()` and the like, for `Number` and all classes of numbers. */
const NUMBER_OBJECT_METHODS: Readonly<Record<string, readonly BuiltinMethodSpec[]>> = {
  intValue: [{ builtin: "Number.intValue", params: [], returnType: TYPE_INT }],
  longValue: [{ builtin: "Number.longValue", params: [], returnType: TYPE_LONG }],
  doubleValue: [{ builtin: "Number.doubleValue", params: [], returnType: TYPE_DOUBLE }],
  byteValue: [{ builtin: "Number.byteValue", params: [], returnType: TYPE_BYTE }],
  shortValue: [{ builtin: "Number.shortValue", params: [], returnType: TYPE_SHORT }],
};

function compareToMethod(type: JavaType): Readonly<Record<string, readonly BuiltinMethodSpec[]>> {
  return { compareTo: [{ builtin: "Wrapper.compareTo", params: [type], returnType: TYPE_INT }] };
}

/** Methods of objects like `Integer` or `Double`. */
const WRAPPER_OBJECT_METHODS: Readonly<Record<string, Readonly<Record<string, readonly BuiltinMethodSpec[]>>>> = {
  Number: NUMBER_OBJECT_METHODS,
  Byte: { ...NUMBER_OBJECT_METHODS, ...compareToMethod(WRAPPER_TYPES.byte) },
  Short: { ...NUMBER_OBJECT_METHODS, ...compareToMethod(WRAPPER_TYPES.short) },
  Integer: { ...NUMBER_OBJECT_METHODS, ...compareToMethod(WRAPPER_TYPES.int) },
  Long: { ...NUMBER_OBJECT_METHODS, ...compareToMethod(WRAPPER_TYPES.long) },
  Double: {
    ...NUMBER_OBJECT_METHODS,
    ...compareToMethod(WRAPPER_TYPES.double),
    isNaN: [{ builtin: "Double.isNaN", params: [], returnType: TYPE_BOOLEAN }],
    isInfinite: [{ builtin: "Double.isInfinite", params: [], returnType: TYPE_BOOLEAN }],
  },
  Character: {
    charValue: [{ builtin: "Character.charValue", params: [], returnType: TYPE_CHAR }],
    ...compareToMethod(WRAPPER_TYPES.char),
  },
  Boolean: {
    booleanValue: [{ builtin: "Boolean.booleanValue", params: [], returnType: TYPE_BOOLEAN }],
    ...compareToMethod(WRAPPER_TYPES.boolean),
  },
};

/** Methods every object has unless its class declares them itself. */
const OBJECT_METHODS: Readonly<Record<string, readonly BuiltinMethodSpec[]>> = {
  equals: [{ builtin: "Object.equals", params: [TYPE_OBJECT], returnType: TYPE_BOOLEAN }],
  toString: [{ builtin: "Object.toString" as const, params: [], returnType: TYPE_STRING }],
  hashCode: [{ builtin: "Object.hashCode", params: [], returnType: TYPE_INT }],
};

/** `valueOf`, `toString` and `compare`, which all wrapper classes have for their simple type. */
function valueMethods(simple: JavaType, isParsable: boolean): Readonly<Record<string, readonly BuiltinMethodSpec[]>> {
  const wrapper = boxedType(simple);
  const parse: BuiltinMethodSpec = { builtin: "Wrapper.parse", params: [TYPE_STRING], returnType: wrapper };
  const box: BuiltinMethodSpec = { builtin: "Wrapper.valueOf", params: [simple], returnType: wrapper };
  return {
    valueOf: isParsable ? [box, parse] : [box],
    toString: [{ builtin: "Wrapper.toString" as const, params: [simple], returnType: TYPE_STRING }],
    compare: [{ builtin: "Wrapper.compare", params: [simple, simple], returnType: TYPE_INT }],
  };
}

/** `Integer.sum(a, b)` and the like. */
function numberMethods(simple: JavaType): Readonly<Record<string, readonly BuiltinMethodSpec[]>> {
  return {
    min: [{ builtin: "Math.min", params: [simple, simple], returnType: simple }],
    max: [{ builtin: "Math.max", params: [simple, simple], returnType: simple }],
    sum: [{ builtin: "Wrapper.sum", params: [simple, simple], returnType: simple }],
  };
}

const BYTE_METHODS: Readonly<Record<string, readonly BuiltinMethodSpec[]>> = {
  ...valueMethods(TYPE_BYTE, true),
  parseByte: [{ builtin: "Byte.parseByte", params: [TYPE_STRING], returnType: TYPE_BYTE }],
};

const SHORT_METHODS: Readonly<Record<string, readonly BuiltinMethodSpec[]>> = {
  ...valueMethods(TYPE_SHORT, true),
  parseShort: [{ builtin: "Short.parseShort", params: [TYPE_STRING], returnType: TYPE_SHORT }],
};

const INTEGER_METHODS: Readonly<Record<string, readonly BuiltinMethodSpec[]>> = {
  ...valueMethods(TYPE_INT, true),
  ...numberMethods(TYPE_INT),
  parseInt: [{ builtin: "Integer.parseInt", params: [TYPE_STRING], returnType: TYPE_INT }],
};

const LONG_METHODS: Readonly<Record<string, readonly BuiltinMethodSpec[]>> = {
  ...valueMethods(TYPE_LONG, true),
  ...numberMethods(TYPE_LONG),
  parseLong: [{ builtin: "Long.parseLong", params: [TYPE_STRING], returnType: TYPE_LONG }],
};

const DOUBLE_METHODS: Readonly<Record<string, readonly BuiltinMethodSpec[]>> = {
  ...valueMethods(TYPE_DOUBLE, true),
  ...numberMethods(TYPE_DOUBLE),
  parseDouble: [{ builtin: "Double.parseDouble", params: [TYPE_STRING], returnType: TYPE_DOUBLE }],
  isNaN: [{ builtin: "Double.isNaN", params: [TYPE_DOUBLE], returnType: TYPE_BOOLEAN }],
  isInfinite: [{ builtin: "Double.isInfinite", params: [TYPE_DOUBLE], returnType: TYPE_BOOLEAN }],
};

const BOOLEAN_METHODS: Readonly<Record<string, readonly BuiltinMethodSpec[]>> = {
  ...valueMethods(TYPE_BOOLEAN, true),
  parseBoolean: [{ builtin: "Boolean.parseBoolean", params: [TYPE_STRING], returnType: TYPE_BOOLEAN }],
};

/** Java offers every method twice: for a `char` and for a code point (`int`). */
function charMethod(builtin: BuiltinCallKind, returnType?: JavaType): readonly BuiltinMethodSpec[] {
  return [TYPE_CHAR, TYPE_INT].map(
    (param): BuiltinMethodSpec => ({ builtin, params: [param], returnType: returnType ?? param }),
  );
}

const CHARACTER_METHODS: Readonly<Record<string, readonly BuiltinMethodSpec[]>> = {
  ...valueMethods(TYPE_CHAR, false),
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
  Byte: BYTE_METHODS,
  Short: SHORT_METHODS,
  Integer: INTEGER_METHODS,
  Long: LONG_METHODS,
  Double: DOUBLE_METHODS,
  Character: CHARACTER_METHODS,
  Boolean: BOOLEAN_METHODS,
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
const TYPE_OBJECT_ARRAY = makeArrayType(TYPE_OBJECT);
/** Classes the workshop lacks; an open call could still give an object of them. */
const TYPE_STRING_BUFFER: ClassType = { kind: "class", name: "java.lang.StringBuffer" };
const TYPE_LOCALE: ClassType = { kind: "class", name: "java.util.Locale" };
const SUPPLIER = "java.util.function.Supplier";
const TYPE_SUPPLIER: ClassType = { kind: "class", name: SUPPLIER };
const TYPE_FLOAT_OBJECT: ClassType = { kind: "class", name: "java.lang.Float" };
const TYPE_CHAR_SEQUENCE: ClassType = { kind: "class", name: CHAR_SEQUENCE };

/**
 * Parameter lists Java accepts for methods the workshop implements only in other variants.
 * `"X object"` stands for a call on an object where the class itself has a method of that name.
 */
const JAVA_ONLY_OVERLOADS: ReadonlyMap<string, readonly (readonly JavaType[])[]> = new Map<string, JavaType[][]>([
  ["new Object", [[]]],
  ["assertThrows", [[makeClassType("Executable"), TYPE_SUPPLIER]]],
  ["Math.round", [[TYPE_FLOAT_OBJECT]]],
  [
    "new String",
    [
      [TYPE_CHAR_ARRAY, TYPE_INT, TYPE_INT],
      [makeArrayType(TYPE_INT), TYPE_INT, TYPE_INT],
      [TYPE_BYTE_ARRAY],
      [TYPE_BYTE_ARRAY, TYPE_INT],
      [TYPE_BYTE_ARRAY, TYPE_STRING],
      [TYPE_BYTE_ARRAY, TYPE_INT, TYPE_INT],
      [TYPE_BYTE_ARRAY, TYPE_INT, TYPE_INT, TYPE_INT],
      [TYPE_BYTE_ARRAY, TYPE_INT, TYPE_INT, TYPE_STRING],
    ],
  ],
  ["String.contains", [[TYPE_CHAR_SEQUENCE]]],
  ["String.indexOf", [[TYPE_INT, TYPE_INT, TYPE_INT], [TYPE_STRING, TYPE_INT, TYPE_INT]]],
  ["String.replace", [[TYPE_CHAR_SEQUENCE, TYPE_CHAR_SEQUENCE]]],
  ["String.startsWith", [[TYPE_STRING, TYPE_INT]]],
  ["String.valueOf", [[TYPE_CHAR_ARRAY, TYPE_INT, TYPE_INT]]],
  ["Boolean.hashCode", [[TYPE_BOOLEAN]]],
  ["Character.hashCode", [[TYPE_CHAR]]],
  ["Byte.hashCode", [[TYPE_BYTE]]],
  ["Byte.parseByte", [[TYPE_STRING, TYPE_INT]]],
  ["Byte.valueOf", [[TYPE_STRING, TYPE_INT]]],
  ["Short.hashCode", [[TYPE_SHORT]]],
  ["Short.parseShort", [[TYPE_STRING, TYPE_INT]]],
  ["Short.valueOf", [[TYPE_STRING, TYPE_INT]]],
  ["Integer.hashCode", [[TYPE_INT]]],
  ["Integer.parseInt", [[TYPE_STRING, TYPE_INT], [TYPE_CHAR_SEQUENCE, TYPE_INT, TYPE_INT, TYPE_INT]]],
  ["Integer.toString", [[TYPE_INT, TYPE_INT]]],
  ["Integer.valueOf", [[TYPE_STRING, TYPE_INT]]],
  ["Long.hashCode", [[TYPE_LONG]]],
  ["Long.parseLong", [[TYPE_STRING, TYPE_INT], [TYPE_CHAR_SEQUENCE, TYPE_INT, TYPE_INT, TYPE_INT]]],
  ["Long.toString", [[TYPE_LONG, TYPE_INT]]],
  ["Long.valueOf", [[TYPE_STRING, TYPE_INT]]],
  ["Double.hashCode", [[TYPE_DOUBLE]]],
  ["new StringBuilder", [[TYPE_INT], [TYPE_CHAR_SEQUENCE]]],
  [
    "StringBuilder.append",
    [
      [TYPE_CHAR_ARRAY],
      [TYPE_CHAR_SEQUENCE],
      [TYPE_STRING_BUFFER],
      [TYPE_CHAR_ARRAY, TYPE_INT, TYPE_INT],
      [TYPE_CHAR_SEQUENCE, TYPE_INT, TYPE_INT],
    ],
  ],
  [
    "StringBuilder.insert",
    [
      ...[TYPE_OBJECT, TYPE_CHAR_SEQUENCE, TYPE_CHAR_ARRAY, TYPE_BOOLEAN, TYPE_CHAR, TYPE_INT, TYPE_LONG, TYPE_DOUBLE].map(
        (value) => [TYPE_INT, value],
      ),
      [TYPE_INT, TYPE_CHAR_ARRAY, TYPE_INT, TYPE_INT],
      [TYPE_INT, TYPE_CHAR_SEQUENCE, TYPE_INT, TYPE_INT],
    ],
  ],
  ["new ArrayList", [[makeClassType("Collection")]]],
  ["new HashMap", [[TYPE_INT], [TYPE_INT, TYPE_DOUBLE], [makeClassType("Map")]]],
  ["HashMap.remove", [[TYPE_OBJECT, TYPE_OBJECT]]],
  ["Map.remove", [[TYPE_OBJECT, TYPE_OBJECT]]],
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
    ...Object.entries(WRAPPER_OBJECT_METHODS).flatMap(([name, table]) => fromTable(`${name} object`, table)),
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
  throwUnsupportedOperation: [
    { builtin: "OideInternal.throwUnsupportedOperation", params: [TYPE_STRING], returnType: TYPE_VOID },
  ],
  throwConcurrentModification: [
    { builtin: "OideInternal.throwConcurrentModification", params: [], returnType: TYPE_VOID },
  ],
  throwNoSuchElement: [{ builtin: "OideInternal.throwNoSuchElement", params: [], returnType: TYPE_VOID }],
  throwIllegalState: [{ builtin: "OideInternal.throwIllegalState", params: [], returnType: TYPE_VOID }],
  requireNonNull: [{ builtin: "OideInternal.requireNonNull", params: [TYPE_OBJECT], returnType: TYPE_VOID }],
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

/** What a call can expect of a method or constructor for objects of a certain type. */
interface CallSignature {
  readonly typeParams: readonly TypeParamSymbol[];
  readonly params: readonly JavaType[];
  readonly returnType: JavaType;
  readonly isVarargs: boolean;
  readonly throws: readonly JavaType[];
  /** The type parameters are those of the class behind `new Name<>`. */
  readonly isDiamond?: boolean;
}

/** What stands in front of the `{` of a class. */
interface ClassHeader {
  readonly typeParams: readonly TypeParamSymbol[];
  readonly superClassName: string | null;
  readonly interfaceNames: readonly string[];
  readonly superTypeArgs: ReadonlyMap<string, readonly JavaType[]>;
  /** `null` without `permits`. */
  readonly permits: readonly string[] | null;
  /** The type parameters that can be named in the class. */
  readonly inside: TypeParamScope;
}

/** What is known about a class before any type is resolved. */
interface ClassDeclaration {
  readonly node: SyntaxNode;
  readonly uri: FileUri;
  /** Keys of its own type parameters. */
  readonly typeParams: readonly string[];
  readonly outer: readonly OuterClass[];
}

/** The type parameters that can be named at some place. */
interface TypeParamScope {
  readonly active: ReadonlyMap<string, TypeParamSymbol>;
  /** Those of classes around `static` code, which cannot be used there (JLS §8.1.3). */
  readonly outOfReach: ReadonlySet<TypeParamSymbol>;
}

/** Whether there is no type parameter and nothing in angle brackets in the type. */
function isPlainType(type: JavaType): boolean {
  if (type.kind === "array") return isPlainType(type.element);
  return type.kind === "primitive" || type.kind === "void" || (type.kind === "class" && type.typeParam === undefined && type.typeArgs === undefined && type.isMixture !== true);
}

/** The same signature with type parameters that occur nowhere else. */
function withOwnTypeParams(signature: CallSignature): CallSignature {
  const own = signature.typeParams.map((tp) => {
    const key = `${tp.key}'`;
    return { ...tp, key, type: { ...tp.type, typeParam: key } };
  });
  const renamed = new Map(signature.typeParams.map((tp, i) => [tp.key, own[i]!.type]));
  return {
    ...signature,
    params: signature.params.map((p) => substituteTypeParams(p, renamed)),
    returnType: substituteTypeParams(signature.returnType, renamed),
    throws: signature.throws.map((t) => substituteTypeParams(t, renamed)),
    typeParams: own.map((tp) => ({ ...tp, bound: substituteTypeParams(tp.bound, renamed) })),
  };
}

/** A signature with types in place of its type parameters. */
interface InstantiatedCall {
  readonly params: readonly JavaType[];
  /** Type of the last parameter, the array of `int... values` included. */
  readonly last: JavaType;
  readonly returnType: JavaType;
  readonly throws: readonly JavaType[];
  /** How far the place of the call can still change the type arguments of the result. */
  readonly openness: InferredTypes["openness"];
  /** Type parameter whose type is not one of those its `extends` allows. */
  readonly outside: TypeParamSymbol | null;
  /** By parameter: if its type names something nothing is known about yet, what fits it anyway (see `withoutGuesses`). */
  readonly guesses: readonly (JavaType | null)[];
  /** See `ClassType.call`; `null` if the place cannot change type arguments. */
  readonly call: OpenCallType | null;
  /** See `ClassType.result`; `null` if the arguments say nothing about the type. */
  readonly result: CallResult | null;
  /** See `OtherView`: the type with what stands behind `? extends` and `? super` in place of the `?`. */
  readonly limits: readonly OtherView[];
  /** See `ClassType.isVague`. */
  readonly isVague: boolean;
}

function isSyntaxError({ phase, severity }: Diagnostic): boolean {
  return (phase === "lex" || phase === "parse") && severity === "error";
}

/** The `T` that `same(least())` gives is as little known as the one `least()` gives, see `OpenCallType.onlyKnown`. */
function withOnlyKnown(type: JavaType, onlyKnown: BoundedParam | undefined): JavaType {
  if (onlyKnown === undefined || type.kind !== "class" || type.openness !== "unknown" || type.call?.declared.typeParam === undefined) return type;
  return { ...type, call: { ...type.call, onlyKnown } };
}

/** So many views are enough for any call someone would write; without a limit, deeply nested ones would take too long. */
const MAX_OTHER_VIEWS = 8;

/** The arguments of a call with another type Java may see for one of them, see `OtherView`. */
interface Trial {
  readonly types: readonly JavaType[];
  readonly nodes: readonly (SyntaxNode | undefined)[];
  /** Which argument that is; -1 for all at once. */
  readonly place: number;
  readonly isForInference: boolean;
}

interface ResolvedCall<T> {
  readonly symbol: T;
  readonly returnType: JavaType;
  readonly packing?: { readonly packed?: PackedArguments };
}

/** `(String, int...)` for three values becomes `(String, int, int)`; `null` if these are too few. */
function expandVarargs(params: readonly JavaType[], count: number): readonly JavaType[] | null {
  const last = params.at(-1);
  if (last?.kind !== "array" || count < params.length - 1) return null;
  return [...params.slice(0, -1), ...Array.from({ length: count - params.length + 1 }, () => last.element)];
}

interface SwitchResult {
  readonly node: SyntaxNode;
  readonly type: JavaType;
}

/** What stands in front of `::`. */
interface ReferenceQualifier {
  /** `null` for an object. */
  readonly className: string | null;
  readonly type: JavaType;
  /** The class has type parameters, but the program names none. */
  readonly isRaw: boolean;
  /** How the generated call names it. */
  readonly source: string;
  /** The value has to be kept until the method is called. */
  readonly needsValue: boolean;
}

/** A method or constructor a method reference may mean, without the object it is called on. */
interface ReferencedMethod {
  readonly params: readonly JavaType[];
  readonly isStatic: boolean;
  readonly isVarargs: boolean;
  readonly isGeneric: boolean;
}

/** The call a method reference stands for once the parameters are known. */
interface ReferencedCall {
  readonly code: GeneratedCode;
  readonly params: readonly LocalVarSymbol[];
  readonly receiver: LocalVarSymbol | null;
  readonly type: JavaType;
}

/** Why `Box<? extends Shape>` does not fit `Box<? extends Shape>`; see `diagTypeMismatch`. */
function unknownIn(expected: readonly JavaType[]): { readonly fitting: string | null } | null {
  const type = expected.find(hasFixedType);
  if (type === undefined) return null;
  const lower = captureOf(type)?.lower ?? null;
  return { fitting: lower === null ? null : describeType(lower) };
}

/** Equal for equal types only. */
function typeKey(type: JavaType): string {
  return JSON.stringify(settledType(type));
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

type Overridden = Pick<MethodSymbol, "className" | "returnType" | "typeParams" | "isStatic" | "isFinal" | "visibility">;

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

/**
 * Why `method`, which returns `own`, cannot take the place of `inherited` in objects of `cls`.
 * `mayErase`: it does without the type arguments of `inherited`, and its return type may as well.
 */
function findOverridingProblem(
  cls: ClassSymbol,
  method: MethodSymbol,
  own: JavaType,
  inherited: Overridden,
  mayErase: boolean,
  isSubtype: TypeRelations,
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
  // JLS §8.4.5
  if (mayErase && canReplaceReturnType(own, erasedType(wanted), isSubtype)) return null;
  return { kind: "returnType", own: describeType(own), wanted: describeType(wanted) };
}

function displaySignature(method: MethodSymbol, params: readonly JavaType[] = method.params.map((p) => p.type)): string {
  return `${method.name}(${params.map(typeToString).join(", ")})`;
}

/** With everything in angle brackets: `<T extends Number> sum(ArrayList<T>)`. */
function displayFullSignature(
  { name }: MethodSymbol,
  { typeParams, params }: { readonly typeParams: readonly TypeParamSymbol[]; readonly params: readonly JavaType[] },
): string {
  const bounds = typeParams.map(({ name: param, bound }) =>
    bound.kind === "class" && bound.name === "Object" && bound.typeParam === undefined ? param : `${param} extends ${describeType(bound)}`,
  );
  return `${bounds.length > 0 ? `<${bounds.join(", ")}> ` : ""}${name}(${params.map(describeType).join(", ")})`;
}

/**
 * What the type parameters in `pattern` stand for if it means `type`: `A` is `String` for `Box<A>` and
 * `Box<String>`. Those about which `type` says nothing are not in `found`.
 */
function collectTypeArgs(pattern: JavaType, type: JavaType, found: Map<string, JavaType>): void {
  if (pattern.kind === "class" && pattern.typeParam !== undefined) {
    if (!found.has(pattern.typeParam)) found.set(pattern.typeParam, type);
  } else if (pattern.kind === "class" && type.kind === "class") {
    pattern.typeArgs?.forEach((arg, i) => {
      if (type.typeArgs?.[i] !== undefined) collectTypeArgs(arg, type.typeArgs[i], found);
    });
  } else if (pattern.kind === "array" && type.kind === "array") {
    collectTypeArgs(pattern.element, type.element, found);
  } else if (pattern.kind === "wildcard" && type.kind === "wildcard") {
    if (pattern.isLower === type.isLower && pattern.bound !== null && type.bound !== null) collectTypeArgs(pattern.bound, type.bound, found);
  }
}

/** For code no other message explains. It must not run, because its result would be wrong. */
function diagUnsupportedPlace(uri: FileUri, node: SyntaxNode, lineIndex: LineIndex): Diagnostic {
  return diagUnsupportedSyntax(uri, node.span, lineIndex, "diese Stelle", "Schreibe sie anders oder lass sie weg.", node.id);
}

/** How many `[]` or `...` stand behind the name or type of a parameter. */
function dimensionsOf(parameter: SyntaxNode): number {
  return countTrailingArrayBrackets(parameter) + (findDirectToken(parameter, TokenKind.Ellipsis) === null ? 0 : 1);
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

/** What certainly fits `<S extends T>` in a `Box<? super A>`: every `A`. In a `Box<?>` nothing known does. */
function leastBound(bound: JavaType): JavaType {
  return bound.kind === "wildcard" && bound.isLower && bound.bound !== null ? bound.bound : bound;
}

/** The type in front of `name = { ... }`, the start value of a field or variable. */
function typeNodeOfInitializer(initializer: SyntaxNode): SyntaxNode | undefined {
  let declaration = initializer.parent;
  while (declaration?.kind === SyntaxKind.VariableDeclarator) declaration = declaration.parent;
  return declaration?.children().find((c) => isTypeNodeKind(c.kind));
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

/** Whether a parameter of type `param` takes `wanted` and nothing else is known about it; `? super Integer` does for `Integer`. */
function takesExactly(param: JavaType, wanted: JavaType): boolean {
  const lower = captureOf(param)?.lower ?? null;
  if (lower !== null) return sameType(lower, wanted);
  if (param.kind === "array" && wanted.kind === "array") return takesExactly(param.element, wanted.element);
  return sameType(param, wanted);
}

class SemanticAnalyzer {
  /** Every map that checking an expression changes has to be made by `attempts.notes()`, see `speculate`. */
  private readonly attempts = new Attempts();
  private readonly files: ParsedFileUnit[] = [];
  private readonly lineIndices = new Map<FileUri, LineIndex>();
  /** Files with a syntax error */
  private readonly damagedFiles = new Set<FileUri>();
  private readonly classes = new Map<string, ClassSymbol>();
  /** Names of the classes in all files, known before any type name is resolved. */
  private readonly ownClassNames = new Set<string>();
  private readonly libraryClassNames = new Set<string>();
  private readonly exprTypes = this.attempts.notes<string, JavaType>();
  private readonly resolvedSymbols = this.attempts.notes<string, ResolvedSymbol>();
  private readonly patternVarsIn = this.attempts.notes<string, readonly LocalVarSymbol[]>();
  private readonly patternVarsBehind = this.attempts.notes<string, readonly LocalVarSymbol[]>();
  private readonly exprFlow = this.attempts.notes<string, { readonly whenTrue: readonly LocalVarSymbol[]; readonly whenFalse: readonly LocalVarSymbol[] }>();
  private readonly diagnostics: Diagnostic[] = [];
  private readonly compilationMode: CompilationUnitMode;
  private readonly hasExceptions: boolean;
  private readonly staticImportsByUri = new Map<FileUri, { className: string; memberName: string | null }[]>();
  private readonly activeTypeParams = this.attempts.notes<string, TypeParamSymbol>();
  private outOfReachTypeParams: ReadonlySet<TypeParamSymbol> = new Set();
  /** All type parameters of the program by their key. */
  private readonly typeParamsByKey = new Map<string, TypeParamSymbol>();
  /** The type parameters that can be named inside each class, those of the classes around it included. */
  private readonly typeParamsInside = new Map<string, TypeParamScope>();
  private readonly declarations = new Map<string, ClassDeclaration>();
  /** `null` while the types in it are resolved. */
  private readonly classHeaders = new Map<string, ClassHeader | null>();
  /** What each call can throw, with the types its type parameters stand for. */
  private readonly throwsOfCalls = this.attempts.notes<string, readonly JavaType[]>();
  private readonly hasInterfaces: boolean;
  private readonly argumentPlaces = this.attempts.notes<string, JavaType>();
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
  /** The code belongs to the creation of an object: a constructor, an initializer block or a start value. */
  private isCreatingObject = false;
  /** The code gives fields their start values, in the order in which it is written. */
  private inInitializer = false;
  /** Kind of the body being checked if `return` is not allowed in it. */
  private bodyWithoutReturn: "initializer" | "recordConstructor" | null = null;
  /** What `break`, `continue` and `yield` can refer to, innermost last. */
  private jumpTargets: JumpTarget[] = [];
  /** Values the enclosing `switch` expressions give, innermost last. */
  private switchResults: SwitchResult[][] = [];
  /** What `return` gives in a lambda expression whose result is still looked for; otherwise `null`. */
  private collectedReturns: SwitchResult[] | null = null;
  /** The learner's program contains a lambda expression. */
  private hasOwnFunctions = false;
  /** Lambda expressions around the code being checked. */
  private lambdaDepth = 0;
  /** The possible values of each `switch` expression and `c ? a : b` by its node key. */
  private readonly branchesOf = this.attempts.notes<string, readonly SwitchResult[]>();
  /** Calls whose type depends on the place `target` the result goes to, by their node key. */
  private readonly openCalls = this.attempts.notes<
    string,
    { complete(target: JavaType): JavaType; fits(target: JavaType): boolean }
  >();
  /**
   * Lambda expressions, method references and calls with such arguments that still wait for the
   * type of their place, by their node key. `null`: there is no such place.
   */
  private readonly unsettled = this.attempts.notes<string, (target: JavaType | null) => JavaType>();
  private readonly constants = new ConstantExpressions({
    symbolOf: (uri, { id }) => this.resolvedSymbols.get(makeNodeKey(uri, id)),
    typeOf: (uri, { id }) => this.exprTypes.get(makeNodeKey(uri, id)),
    checkStartValue: (field, value) => this.checkStartValueEarly(field, value),
  });
  /** Types inside `<...>` behind the class name `owner`. They are checked when all classes are known. */
  private readonly usedTypeArguments = this.attempts.notes<
    string,
    {
      readonly uri: FileUri;
      readonly lineIndex: LineIndex;
      readonly node: SyntaxNode;
      readonly type: JavaType;
      readonly owner: string;
      /** All types between the `<` and `>`. */
      readonly args: readonly JavaType[];
      readonly index: number;
    }
  >();
  /** How many types stand behind a class name, to be checked with the ones above. */
  private readonly typeArgumentCounts: {
    readonly uri: FileUri;
    readonly lineIndex: LineIndex;
    readonly node: SyntaxNode;
    readonly owner: string;
    readonly count: number;
    readonly isTypeParam: boolean;
  }[] = [];
  /** Class directly around a nested class. */
  private readonly enclosingClassNames = new Map<string, string>();
  /** Class a nested class is written in, or the class itself. */
  private readonly outermostClassNames = new Map<string, string>();
  private readonly methodResolver = new MethodResolver(this.classes, (sub, sup) => this.isSubtype(sub, sup));
  private readonly hierarchy: TypeHierarchy = {
    isSubclass: (sub, sup) => this.isSubtype(sub, sup),
    isInterface: (name) => name === CHAR_SEQUENCE || name === SUPPLIER || (this.classes.get(name)?.isInterface ?? (!this.hasInterfaces && isJavaInterface(name))),
    isEnum: (name) => this.classes.get(name)?.isEnum === true,
    boundOf: (key) => this.typeParamsByKey.get(key)?.bound ?? TYPE_OBJECT,
    asSuper: (type, name) => this.asSuper(type, name),
    superNames: (type) => (type.kind === "class" ? this.superTypesOf(type) : []),
    functionOf: (type, paramTypes) => this.functional.signatureOf(type, paramTypes),
    limitsOf: ({ name, typeArgs = [] }) => {
      const params = this.classes.get(name)?.allTypeParams ?? [];
      const known = new Map(params.map((tp, i) => [tp.key, typeArgs[i] ?? tp.type]));
      return params.map((tp) => substituteTypeParams(tp.bound, known));
    },
  };
  private captureCount = 0;
  /** The numbers already given to the `?` of an expression, by its place and type. */
  private readonly captureIds = new Map<string, number>();
  private readonly functional = new FunctionalInterfaces(this.classes, this.methodResolver, this.hierarchy);
  /** From here on, no class gets another method or superclass. */
  private areClassesComplete = false;
  /** What `collectMethods` found, for each class of an object or `A & I`. */
  private readonly collectedMethods = new Map<string, Map<string, readonly MethodSymbol[]>>();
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
      this.addFile({ uri: THROWABLES_URI, source: getThrowablesSource(this.ownClassNames) });
    }
    const { source, hasCollections } = getLibraryInterfaces(inputs, this.ownClassNames);
    this.hasInterfaces = hasCollections;
    if (source !== "") this.addFile({ uri: INTERFACES_URI, source });
  }

  private addFile({ uri, source }: SourceFileInput): void {
    const parseResult = parseFile(uri, source, this.compilationMode);
    this.files.push({ uri, parseResult });
    this.lineIndices.set(uri, parseResult.lineIndex);
    this.diagnostics.push(...parseResult.diagnostics);
    if (parseResult.diagnostics.some(isSyntaxError)) this.damagedFiles.add(uri);
    const names = uri.startsWith("stdlib:") ? this.libraryClassNames : this.ownClassNames;
    this.collectClassNames(parseResult.root, uri, names);
  }

  analyze(): SemanticModel {
    // Phase 1: Declaration Index & Inheritance Validation
    const hasLibrary = this.files.some(
      (f) => f.uri.startsWith("stdlib:") && f.uri !== THROWABLES_URI && f.uri !== INTERFACES_URI,
    );
    const reservedNames = hasLibrary ? RESERVED_CLASS_NAMES : [];
    for (const unit of this.files) {
      if (!unit.uri.startsWith("stdlib:")) this.reportUnsupportedSyntax(unit, reservedNames);
    }
    const reportedBefore = this.diagnostics.length;
    for (const unit of this.files) this.indexCompilationUnit(unit);
    this.validateInheritanceHierarchy();
    for (const { uri, lineIndex, node, type } of this.throwsNodes) {
      if (this.isThrowable(type)) continue;
      const problem = { kind: "notThrowable", type: describeType(type), place: "throws" } as const;
      this.diagnostics.push(diagExceptionProblem(uri, node.span, lineIndex, problem, node.id));
    }
    this.synthesizeDefaultConstructors();

    // Phase 2: Body Typechecking & CFG
    this.areClassesComplete = true;
    for (const cls of this.classes.values()) {
      this.checkClassContract(cls);
      this.checkClassBodies(cls, () => this.checkClassBodiesInner(cls));
    }
    if (this.hasOwnFunctions) this.checkCapturedVariables();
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
      diagnostics: this.withoutConsequences(),
      hasErrors,
      compilationMode: this.compilationMode,
      hasExceptions: this.hasExceptions,
      hasInterfaces: this.hasInterfaces,
      relations: this.hierarchy,
      argumentPlaces: this.argumentPlaces,
      interfaceName: (name) => this.interfaceName(name),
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
      isSubtype: (sub, sup) => isAssignableStrict(sup, sub, this.hierarchy),
      symbolOf: (uri, { id }) => this.resolvedSymbols.get(makeNodeKey(uri, id)),
      typeOf: (uri, { id }) => this.exprTypes.get(makeNodeKey(uri, id)),
      neverCompletes: (stmt) => this.alwaysReturns(stmt),
      throwsOfCall: (uri, { id }) => this.throwsOfCalls.get(makeNodeKey(uri, id)) ?? [],
      throwsSeenFrom: (cls, member) =>
        (member.throws ?? []).map((type) => this.methodResolver.typeSeenFrom(cls.name, member, type)),
      overridesOf: (cls) => this.overridesOf(cls),
      report: (_uri, place, problem) => this.reportException(place, problem),
    });
    for (const cls of this.classes.values()) {
      if (cls.uri.startsWith("stdlib:") || cls.hasCyclicInheritance) continue;
      this.currentUri = cls.uri;
      this.currentLineIndex = this.lineIndices.get(cls.uri)!;
      rules.checkClass(cls);
    }
  }

  /** Variables from outside keep their value while a lambda expression uses them (JLS §15.27.2). */
  private checkCapturedVariables(): void {
    for (const cls of this.classes.values()) {
      if (cls.uri.startsWith("stdlib:")) continue;
      const lineIndex = this.lineIndices.get(cls.uri)!;
      const roots = [
        ...cls.initializers.map(({ code }) => (code.kind === "block" ? code.blockNode : code.valueNode)),
        ...[...cls.constructors, ...cls.methods].map((m) => m.bodyNode),
        ...(cls.enumConstants ?? []).map((ec) => ec.argListNode),
      ];
      const symbolOf = (uri: FileUri, id: number): ResolvedSymbol | undefined => this.resolvedSymbols.get(makeNodeKey(uri, id));
      const callsOther = (body: SyntaxNode): boolean => cls.constructors.some((c) => c.bodyNode === body && calledConstructor(c)?.keyword === "this");
      for (const { field, use } of findEarlyFields(cls, callsOther, symbolOf)) {
        this.diagnostics.push(diagFieldWithoutValue(cls.uri, use.span, lineIndex, field.name, use.id));
      }
      for (const root of new Set(roots)) {
        if (root === null) continue;
        for (const { kind, variable, use, change } of findCaptureProblems(cls.uri, root, symbolOf)) {
          const line = change === null ? 0 : lineIndex.spanToLineColSpan(change.span).start.line;
          this.diagnostics.push(
            kind === "noValue"
              ? diagNoValueYet(cls.uri, use.span, lineIndex, variable.name, true, use.id)
              : diagNotEffectivelyFinal(cls.uri, use.span, lineIndex, variable.name, line, change === null, use.id),
          );
        }
      }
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
          ? this.methodResolver.findInClasses(cls.name, overridden)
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

  private collectClassNames(root: SyntaxNode, uri: FileUri, names: Set<string>): void {
    for (const { name, enclosing, node } of findDeclaredTypes(root, this.isCompactSource(root) ? [COMPACT_CLASS_NAME] : [])) {
      const around = enclosing.at(-1) ?? null;
      // The first type of a name counts, the others are reported.
      if (names.has(name)) continue;
      names.add(name);
      if (!this.declarations.has(name)) this.declarations.set(name, this.readDeclaration(node, name, uri, around));
      this.outermostClassNames.set(name, enclosing[0] ?? name);
      if (around !== null) this.enclosingClassNames.set(name, around);
    }
  }

  private readDeclaration(node: SyntaxNode, name: string, uri: FileUri, enclosing: string | null): ClassDeclaration {
    const around = enclosing === null ? undefined : this.declarations.get(enclosing);
    // Interfaces, records and enums are `static` by themselves, and so is every class in an interface (JLS §9.5).
    const isInner =
      node.kind === SyntaxKind.ClassDecl &&
      !hasModifier(node, TokenKind.StaticKeyword) &&
      around?.node.kind !== SyntaxKind.InterfaceDecl;
    const typeParams = (findDirectChild(node, SyntaxKind.TypeParameterList)?.children() ?? []).flatMap((child) => {
      const nameTok = child.kind === SyntaxKind.TypeParameter ? findDirectToken(child, TokenKind.Identifier) : null;
      return nameTok === null ? [] : [`${name}.${nameTok.text}`];
    });
    const isInGeneric = isInner && around !== undefined && (around.typeParams.length > 0 || around.outer.length > 0);
    const outer = isInGeneric ? [{ name: enclosing!, typeParams: around.typeParams }, ...around.outer] : [];
    return { node, uri, typeParams, outer };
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

  /** The messages without what only follows from a syntax error in the same line. What the workshop does not know stays true. */
  private withoutConsequences(): readonly Diagnostic[] {
    const lineOf = ({ uri, lineCol }: Diagnostic): string => `${uri}:${lineCol.start.line}`;
    const damaged = new Set(this.diagnostics.filter(isSyntaxError).map(lineOf));
    return this.diagnostics.filter((d) => isSyntaxError(d) || d.severity !== "error" || d.code === "J205" || !damaged.has(lineOf(d)));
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
        allTypeParams: [],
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

  /** The type parameters declared by `node` and named inside it from now on. `owner` makes their keys unique. */
  private enterTypeParameters(node: SyntaxNode, owner: string, uri: FileUri, lineIndex: LineIndex): TypeParamSymbol[] {
    const declared = (findDirectChild(node, SyntaxKind.TypeParameterList)?.children() ?? []).flatMap((child) => {
      const nameTok = child.kind === SyntaxKind.TypeParameter ? findDirectToken(child, TokenKind.Identifier) : null;
      if (nameTok === null) return [];
      const boundNodes = child.children().filter((c) => c.kind === SyntaxKind.TypeReference);
      const noClass = child.children().find((c) => c.kind === SyntaxKind.ArrayType || c.kind === SyntaxKind.PrimitiveType);
      if (noClass !== undefined) this.diagnostics.push(diagNoClassAsBound(uri, noClass.span, lineIndex, noClass.text().trim(), noClass.id));
      return [{ node: child, name: nameTok.text, key: `${owner}.${nameTok.text}`, boundNodes }];
    });
    // A bound may name the parameters themselves: `<T extends Comparable<T>>`.
    const boundNodesOf = new Map(declared.map(({ name, boundNodes }) => [name, boundNodes]));
    const isCyclic = (name: string): boolean => {
      const seen = new Set<string>();
      let next: string | undefined = name;
      while (next !== undefined && !seen.has(next)) {
        seen.add(next);
        const boundNode: SyntaxNode | undefined = boundNodesOf.get(next)?.[0];
        next = boundNode && this.extractTypeReferenceName(boundNode, uri);
      }
      return next === name;
    };
    const erasedBound = (name: string, seen: readonly string[] = []): string => {
      const boundNode = boundNodesOf.get(name)?.[0];
      if (boundNode === undefined || seen.includes(name)) return "Object";
      const boundName = this.extractTypeReferenceName(boundNode, uri);
      if (boundNodesOf.has(boundName)) return erasedBound(boundName, [...seen, name]);
      return this.activeTypeParams.get(boundName)?.boundName ?? boundName;
    };
    for (const { name, key } of declared) {
      const boundName = erasedBound(name);
      const type = { ...(this.numberClass(boundName) ?? makeClassType(boundName)), typeParam: key };
      this.activeTypeParams.set(name, { name, key, boundName, type, bound: TYPE_OBJECT });
    }
    return declared.map(({ node: paramNode, name, key, boundNodes }) => {
      let [bound = TYPE_OBJECT] = boundNodes.map((boundNode) => this.resolveTypeNode(boundNode, uri, lineIndex));
      if (isCyclic(name)) {
        this.diagnostics.push(diagCyclicTypeParameter(uri, paramNode.span, lineIndex, name, paramNode.id));
        bound = TYPE_OBJECT;
      }
      const known = this.activeTypeParams.get(name)!;
      const param: TypeParamSymbol = { ...known, bound: bound.kind === "class" ? bound : TYPE_OBJECT };
      this.activeTypeParams.set(name, param);
      this.typeParamsByKey.set(key, param);
      return param;
    });
  }

  private typeParameterScope(): TypeParamScope {
    return { active: new Map(this.activeTypeParams), outOfReach: this.outOfReachTypeParams };
  }

  /** The ones in the body of a class: inside `class Box<T> { class T { } }`, `T` is the class (JLS §6.4.1). */
  private typeParametersInside(className: string): TypeParamScope {
    const { active, outOfReach } = this.typeParameterScope();
    const isMember = (name: string): boolean => this.enclosingClassNames.get(name) === className;
    return {
      active: new Map([...active].filter(([name]) => !isMember(name))),
      outOfReach: new Set([...outOfReach].filter(({ name }) => !isMember(name))),
    };
  }

  private restoreTypeParameters(saved: TypeParamScope | undefined): void {
    this.activeTypeParams.clear();
    for (const [name, param] of saved?.active ?? []) this.activeTypeParams.set(name, param);
    this.outOfReachTypeParams = saved?.outOfReach ?? new Set();
  }

  /** `static` code belongs to no object, so there is no `T` of the class for it (JLS §8.1.3). */
  private enterStaticScope(): void {
    this.outOfReachTypeParams = new Set([...this.outOfReachTypeParams, ...this.activeTypeParams.values()]);
    this.activeTypeParams.clear();
  }

  private outerOf(className: string): readonly OuterClass[] {
    return this.declarations.get(className)?.outer ?? [];
  }

  /** The type parameters with these keys, as types. */
  private typesOfParams(keys: readonly string[]): readonly JavaType[] {
    return keys.map((key) => this.typeParamsByKey.get(key)?.type ?? TYPE_ERROR);
  }

  /** The keys belonging to `ClassSymbol.allTypeParams`. */
  private allTypeParamKeys(className: string): readonly string[] {
    const { typeParams = [], outer = [] } = this.declarations.get(className) ?? {};
    return [...typeParams, ...outer.flatMap((cls) => cls.typeParams)];
  }

  /**
   * What the classes around the inner class `name` stand for where `node` names it without them:
   * `[T]` inside of `Chain<T>`, `[String]` inside of `class Names extends Chain<String>`;
   * `undefined` for a raw type, as with `extends Chain` (JLS §4.8, §8.5).
   */
  private outerArgsAt(node: SyntaxNode, name: string): readonly JavaType[] | undefined {
    const owner = this.enclosingClassNames.get(name);
    if (owner === undefined) return undefined;
    let part = node;
    for (let parent = node.parent; parent !== null; part = parent, parent = parent.parent) {
      if (part.kind !== SyntaxKind.ClassBody && part.kind !== SyntaxKind.EnumBody) continue;
      const className = isTypeDeclaration(parent) ? findDeclaredTypeName(parent)?.text : undefined;
      if (className === undefined) continue;
      const seen = this.superclassArgs(className, this.typesOfParams(this.allTypeParamKeys(className)), owner);
      if (seen !== null) return seen;
    }
    return undefined;
  }

  /**
   * Type arguments of the superclass `target` for a `className` with the type arguments `args`; `undefined`
   * if one of the classes between them is raw, `null` if there is no such superclass.
   */
  private superclassArgs(
    className: string,
    args: readonly JavaType[] | undefined,
    target: string,
    visited: readonly string[] = [],
  ): readonly JavaType[] | undefined | null {
    if (className === target) return args;
    const header = visited.includes(className) ? null : this.headerOf(className);
    if (header === null || header.superClassName === null) return null;
    const keys = this.allTypeParamKeys(className);
    const known = new Map(keys.map((key, i) => [key, args?.[i] ?? TYPE_ERROR]));
    const isRaw = keys.length > 0 && args === undefined;
    const superArgs = isRaw ? undefined : header.superTypeArgs.get(header.superClassName);
    const seen = superArgs?.map((arg) => substituteTypeParams(arg, known));
    return this.superclassArgs(header.superClassName, seen, target, [...visited, className]);
  }

  /** The part in front of the `{` of a class or interface, also before the class itself has its turn. */
  private headerOf(className: string): ClassHeader | null {
    const known = this.classHeaders.get(className);
    if (known !== undefined) return known;
    const declaration = this.declarations.get(className);
    if (declaration === undefined || (declaration.node.kind !== SyntaxKind.ClassDecl && declaration.node.kind !== SyntaxKind.InterfaceDecl)) {
      return null;
    }
    this.classHeaders.set(className, null);
    const enclosing = this.enclosingClassNames.get(className);
    const savedTypeParams = this.typeParameterScope();
    if (enclosing !== undefined) this.headerOf(enclosing);
    if (enclosing !== undefined && this.declarations.has(enclosing) && !this.typeParamsInside.has(enclosing)) {
      this.classHeaders.delete(className);
      return null;
    }
    this.restoreTypeParameters(enclosing === undefined ? undefined : this.typeParamsInside.get(enclosing));
    const header = this.readHeader(declaration, className);
    this.restoreTypeParameters(savedTypeParams);
    this.classHeaders.set(className, header);
    return header;
  }

  private readHeader({ node, uri }: ClassDeclaration, className: string): ClassHeader {
    const lineIndex = this.lineIndices.get(uri)!;
    const isInterface = node.kind === SyntaxKind.InterfaceDecl;
    const isInInterface = node.parent?.parent?.kind === SyntaxKind.InterfaceDecl;
    if (isInterface || isInInterface || hasModifier(node, TokenKind.StaticKeyword)) this.enterStaticScope();
    const typeParams = this.enterTypeParameters(node, className, uri, lineIndex);
    const inside = this.typeParametersInside(className);
    this.typeParamsInside.set(className, inside);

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
        const refName = this.extractTypeReferenceName(el, uri);
        if (clause === "permits") {
          // `Shape.Circle` is the class `Circle` written inside of `Shape`.
          permits?.push(el.tokens().at(-1)?.text ?? "");
        } else if (refName.length > 0 && !this.reportTypeParameter(el, uri, lineIndex)) {
          const typeArgs = this.resolveTypeArguments(el, uri, lineIndex, "superclass");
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
    return { typeParams, superClassName, interfaceNames, superTypeArgs, permits, inside };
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

    const header = this.headerOf(className);
    if (header === null) return;
    const { typeParams, superClassName, interfaceNames, superTypeArgs, permits } = header;
    const savedTypeParams = this.typeParameterScope();
    this.restoreTypeParameters(header.inside);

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
      allTypeParams: this.allTypeParamKeys(className).flatMap((key) => this.typeParamsByKey.get(key) ?? []),
      outer: this.outerOf(className),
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

    this.restoreTypeParameters(savedTypeParams);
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

    const savedTypeParams = this.typeParameterScope();
    this.enterStaticScope();
    const typeParams = this.enterTypeParameters(node, recordName, uri, lineIndex);
    this.typeParamsInside.set(recordName, this.typeParametersInside(recordName));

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
        const refName = this.extractTypeReferenceName(el, uri);
        if (refName.length > 0 && !this.reportTypeParameter(el, uri, lineIndex)) {
          const typeArgs = this.resolveTypeArguments(el, uri, lineIndex, "superclass");
          if (typeArgs !== undefined) superTypeArgs.set(refName, typeArgs);
          interfaceNames.push(refName);
        }
      }
    }

    // Extract record components from RecordHeader
    const components: ParameterSymbol[] = [];
    const header = findDirectChild(node, SyntaxKind.RecordHeader);
    if (header !== null) {
      const last = header.children().findLast((c) => c.kind === SyntaxKind.RecordComponent);
      for (const comp of header.children()) {
        if (comp.kind !== SyntaxKind.RecordComponent) continue;
        if (comp !== last && findDirectToken(comp, TokenKind.Ellipsis) !== null) {
          this.diagnostics.push(diagMisplacedVarargs(uri, comp.span, lineIndex, comp.id));
        }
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
      allTypeParams: typeParams,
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
    this.restoreTypeParameters(this.typeParamsInside.get(recordName));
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
        ...(isVarargsDeclaration(node) ? { isVarargs: true } : {}),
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

    this.restoreTypeParameters(savedTypeParams);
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

    const savedTypeParams = this.typeParameterScope();
    this.enterStaticScope();
    this.typeParamsInside.set(enumName, this.typeParametersInside(enumName));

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
        const refName = this.extractTypeReferenceName(el, uri);
        if (refName.length > 0 && !this.reportTypeParameter(el, uri, lineIndex)) {
          const typeArgs = this.resolveTypeArguments(el, uri, lineIndex, "superclass");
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
      allTypeParams: [],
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
    if (this.hasInterfaces) {
      const comparable = this.interfaceName("Comparable");
      interfaceNames.push(comparable);
      superTypeArgs.set(comparable, [enumType]);
      cls.methods.push({
        id: `${enumName}.compareTo(${enumName})`,
        className: enumName,
        name: "compareTo",
        returnType: TYPE_INT,
        params: [{ name: "o", type: enumType, isFinal: false, span: nameTok.span }],
        isStatic: false,
        isFinal: true,
        annotations: [],
        syntheticKind: { kind: "enum_compareTo" },
        uri,
        nodeId: node.id,
        span: nameTok.span,
        bodyNode: null,
      });
    }

    // Synthetic instance fields for name() and ordinal()
    this.registerField(cls, "$name", TYPE_STRING, { isStatic: false, isFinal: true }, uri, node.id, nameTok.span, null, lineIndex);
    this.registerField(cls, "$ordinal", TYPE_INT, { isStatic: false, isFinal: true }, uri, node.id, nameTok.span, null, lineIndex);

    this.restoreTypeParameters(this.typeParamsInside.get(enumName));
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

    this.restoreTypeParameters(savedTypeParams);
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

    const savedTypeParams = this.typeParameterScope();
    if (modifiers.isStatic) this.enterStaticScope();
    const typeNode = node.children().find((c) => isTypeNodeKind(c.kind));
    const baseType = typeNode ? this.resolveTypeNode(typeNode, uri, lineIndex) : TYPE_ERROR;
    this.restoreTypeParameters(savedTypeParams);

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
    const savedTypeParams = this.typeParameterScope();
    if (isStatic) this.enterStaticScope();
    const isVarargs = isVarargsDeclaration(node);
    const typeParams = this.enterTypeParameters(node, `${cls.name}.${nameTok.text}@${node.id}`, uri, lineIndex);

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
    const throwsTypes = this.extractThrows(node, uri, lineIndex);
    this.restoreTypeParameters(savedTypeParams);
    const bodyNode = findDirectChild(node, SyntaxKind.Block);

    const sig = methodSignatureKey(nameTok.text, params);
    const duplicate = cls.methods.find(
      (m) =>
        m.name === nameTok.text &&
        m.params.length === params.length &&
        m.params.every((p, i) => typeToString(p.type) === typeToString(params[i]!.type)),
    );
    if (duplicate !== undefined) {
      this.diagnostics.push(
        diagDuplicateDeclaration(uri, nameTok.span, lineIndex, "Methode", sig, node.id),
      );
      return;
    }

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
      ...(typeParams.length > 0 ? { typeParams } : {}),
      ...(isVarargs ? { isVarargs } : {}),
      annotations,
      uri,
      nodeId: node.id,
      span: nameTok.span,
      bodyNode,
      ...(throwsTypes.length > 0 ? { throws: throwsTypes } : {}),
    });
  }

  private extractThrows(node: SyntaxNode, uri: FileUri, lineIndex: LineIndex): JavaType[] {
    const clause = findDirectChild(node, SyntaxKind.ThrowsClause);
    if (clause === null) return [];
    return clause.children().flatMap((typeNode) => {
      const type = this.resolveTypeNode(typeNode, uri, lineIndex);
      if (isErrorType(type)) return [];
      this.throwsNodes.push({ uri, lineIndex, node: typeNode, type });
      return [type];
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
      ...(isVarargsDeclaration(node) || (isCompactRecordCtor && isVarargsDeclaration(node.parent?.parent ?? node)) ? { isVarargs: true } : {}),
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
    const last = paramListNode.children().findLast((c) => c.kind === SyntaxKind.Parameter);
    for (const child of paramListNode.children()) {
      if (child.kind !== SyntaxKind.Parameter) continue;
      if (child !== last && findDirectToken(child, TokenKind.Ellipsis) !== null) {
        this.diagnostics.push(diagMisplacedVarargs(uri, child.span, lineIndex, child.id));
      }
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

  /** Superclasses and interfaces of a class that is not written in Java here. */
  private builtinSuperTypes(name: string): readonly ClassType[] {
    const type = makeClassType(name);
    const isFloat = name === TYPE_FLOAT_OBJECT.name;
    if (!isStringType(type) && !isWrapperType(type) && !isFloat) return [];
    return [
      ...((isNumericType(unboxedType(type)) && type.wraps !== "char") || isFloat ? [TYPE_NUMBER] : []),
      ...(this.hasInterfaces ? [makeClassType(this.interfaceName("Comparable"), [type])] : []),
    ];
  }

  private asSuper(type: ClassType, name: string): ClassType | null {
    if (type.alsoIs !== undefined) {
      const part = typeWithMembersOf(type, name, (sub, sup) => this.asSuper(makeClassType(sub), sup) !== null);
      return part === undefined ? null : this.asSuper(part, name);
    }
    if (type.typeParam !== undefined) {
      const bound = this.hierarchy.boundOf(type.typeParam);
      return bound.kind === "class" ? this.asSuper(bound, name) : null;
    }
    if (name === "Object") return TYPE_OBJECT;
    if (type.name === name) return this.withLimits(type);
    if (name === CHAR_SEQUENCE) return isStringType(type) || this.isStringBuilder(type) ? TYPE_CHAR_SEQUENCE : null;
    return (
      this.builtinSuperTypes(type.name).find((superType) => superType.name === name) ??
      this.methodResolver.asSuper(this.withLimits(type), name)
    );
  }

  /** Every `?` stands for a type that at least fits `extends` of its type parameter (JLS §5.1.10). */
  private withLimits(type: ClassType): ClassType {
    if (type.typeArgs?.some((arg) => arg.kind === "wildcard") !== true) return type;
    const params = this.classes.get(type.name)?.allTypeParams ?? [];
    const args = new Map<string, JavaType>();
    const open = new Set<string>();
    // With the limits of the others in it: `Box<?, ?>` for `<A extends ArrayList<B>, B extends Number>` holds lists of numbers.
    const limitOf = (arg: Wildcard, { key, bound }: TypeParamSymbol) => {
      const own = arg.isLower || arg.bound === null ? TYPE_OBJECT : arg.bound;
      let known: JavaType | undefined;
      return (): JavaType => {
        if (known !== undefined) return known;
        if (open.has(key)) return own;
        open.add(key);
        const declared = upperBound(substituteTypeParams(bound, args));
        // Of `? extends ArrayList<?>` and `extends ArrayList<Integer>` the second one says more.
        const limit = isSubtypeOf(own, declared, this.hierarchy) ? declared : own;
        open.delete(key);
        if (open.size === 0) known = limit;
        return limit;
      };
    };
    const typeArgs = type.typeArgs.map((arg, i) => {
      const param = params[i];
      if (param === undefined || arg.kind !== "wildcard" || arg.limit !== undefined || sameType(param.bound, TYPE_OBJECT)) return arg;
      // Between `? super Number` and `T extends Number` is only `Number`.
      if (arg.isLower && arg.bound !== null && sameType(arg.bound, param.bound)) return arg.bound;
      return { ...arg, limit: limitOf(arg, param) };
    });
    params.forEach((param, i) => {
      const arg = typeArgs[i] ?? erasedType(param.bound);
      // Both `B` in `<A extends Pair<B, B>, B>` are the same type.
      args.set(param.key, arg.kind === "wildcard" ? { ...arg, origin: arg.origin ?? param.key } : arg);
    });
    return { ...type, typeArgs };
  }

  private isFinalClass(name: string): boolean {
    const cls = this.classes.get(name);
    if (cls === undefined) return name === "String" || isWrapperType(makeClassType(name));
    return cls.isFinal || cls.isRecord === true || cls.isEnum === true;
  }

  /** Name of the direct superclass, or `null` if it is just `Object`. */
  private superClassOf(name: string): string | null {
    return this.classes.get(name)?.superClassName ?? null;
  }

  private isSubtype(subClassName: string, superClassName: string): boolean {
    if (subClassName === superClassName) return true;
    if (superClassName === "Object") return true;
    if (this.builtinSuperTypes(subClassName).some((type) => type.name === superClassName)) return true;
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

  /** Name of a library interface in this program, even if the learner has a class of that name. */
  private interfaceName(name: JavaInterfaceName): string {
    return throwableClassName(name, this.ownClassNames);
  }

  /** Name of the type of `System.in`, even if the learner has a class `InputStream`. */
  private inputStreamName(): string {
    return this.ownClassNames.has("InputStream") ? "java.io.InputStream" : "InputStream";
  }

  private extractTypeReferenceName(node: SyntaxNode, uri = this.currentUri): string {
    const parts: string[] = [];
    for (const tok of node.tokens()) {
      if (tok.kind === TokenKind.Identifier) {
        parts.push(tok.text);
      }
    }
    return this.resolveClassName(parts, uri);
  }

  /** The type parameter `node`, which names the class `name`, means: `T`, but not `Outer.T`. */
  private typeParameterOf(node: SyntaxNode, name: string): TypeParamSymbol | undefined {
    const isQualified = node.tokens().filter((t) => t.kind === TokenKind.Identifier).length > 1;
    return isQualified ? undefined : this.activeTypeParams.get(name);
  }

  /** Reports a type parameter where Java needs a class: `T`, or `T.Inner`, which belongs to no class. */
  private reportTypeParameter(node: SyntaxNode, uri: FileUri, lineIndex: LineIndex): boolean {
    const names = node.kind === SyntaxKind.TypeReference ? node.tokens().filter((t) => t.kind === TokenKind.Identifier) : [];
    const name = names[0]?.text ?? dottedName(node)?.split(".")[0] ?? "";
    if (!this.activeTypeParams.has(name)) return this.reportOutOfReach(node, name, uri, lineIndex);
    this.diagnostics.push(diagTypeParameterAsClass(uri, node.span, lineIndex, name, this.ownClassNames.has(name), node.id));
    return true;
  }

  /** `Outer.Inner` -> `Inner`, `java.io.IOException` -> `IOException`; unchanged if there is no such class. */
  private resolveClassName(parts: readonly string[], uri = this.currentUri): string {
    const name = parts.join(".");
    // `T.Inner` in `class Box<T>` is no class, even next to an own class `T` (JLS §6.5.5.2).
    if (parts.length > 1 && (this.activeTypeParams.has(parts[0]!) || this.isOutOfReach(parts[0]!))) return name;
    if (name === "Map.Entry" || name === "java.util.Map.Entry") {
      if (name !== "Map.Entry" || !this.ownClassNames.has("Map")) return this.interfaceName("Entry");
      // An own class `Map` hides the one of Java, with everything in it.
      return this.outermostClassNames.get("Entry") === "Map" ? "Entry" : name;
    }
    // The library never means a class of the learner.
    if (uri.startsWith("stdlib:") && isLibraryInterface(name)) return throwableClassName(name, this.ownClassNames);
    const simpleName = parts.at(-1) ?? "";
    const throwable = parts.length > 1 ? qualifiedThrowableName(simpleName) : null;
    // The learner's own class of the same name is a different one than `java.lang.Error`.
    if (throwable === name) return this.throwableName(simpleName);
    if (isJavaInterface(simpleName) && qualifiedLibraryName(simpleName) === name) return this.interfaceName(simpleName);
    if (this.ownClassNames.has(simpleName)) {
      return parts.every((part, i) => i === 0 || this.enclosingClassNames.get(part) === parts[i - 1]) ? simpleName : name;
    }
    return throwable !== null ? name : simpleNameOfJavaClass(name);
  }

  /** `Box<Punkt>` needs `Punkt` to be what `class Box<T extends Form>` asks for (JLS §4.5). */
  private checkTypeArgumentBounds(): void {
    // Generated code repeats what the program says about a method reference.
    const isWritten = ({ uri }: { readonly uri: FileUri }): boolean => this.lineIndices.has(uri);
    for (const { uri, lineIndex, node, owner, count, isTypeParam } of this.typeArgumentCounts.filter(isWritten)) {
      const isGeneric = !isTypeParam && this.numberClass(owner) === null && !BUILTIN_TYPES.has(owner);
      const expected = isGeneric ? this.declarations.get(owner)?.typeParams.length : 0;
      // `<>` is only right behind `new`.
      if (expected !== undefined && (count !== expected || count === 0)) {
        this.diagnostics.push(diagTypeArgumentCount(uri, node.span, lineIndex, owner, expected, count, node.id));
      }
    }
    for (const { uri, lineIndex, node, type, owner, args, index } of [...this.usedTypeArguments.values()].filter(isWritten)) {
      const params = this.classes.get(owner)?.allTypeParams ?? [];
      const param = params[index];
      if (param === undefined || type.kind === "error") continue;
      const { typeArgs } = this.withLimits(makeClassType(owner, args));
      // A `? super Number` counts as written here, also where only `Number` is possible.
      const argFor = (i: number): JavaType | undefined => (args[i]?.kind === typeArgs?.[i]?.kind ? typeArgs?.[i] : args[i]);
      const bound = substituteTypeParams(param.bound, new Map(params.map((p, i) => [p.key, argFor(i) ?? p.bound])));
      const value = type.kind === "wildcard" ? type.bound : type;
      if (value === null) continue;
      const fits =
        type.kind !== "wildcard"
          ? isSubtypeOf(bound, value, this.hierarchy)
          : type.isLower ? this.canBeAbove(value, bound) : this.canMeetBound(value, bound);
      if (fits) continue;
      this.diagnostics.push(diagTypeMismatch(uri, node.span, lineIndex, describeType(bound), describeType(value), node.id));
    }
  }

  /** Whether `? super value` may stand for a type parameter that extends `bound` (JLS §4.5). */
  private canBeAbove(value: JavaType, bound: JavaType): boolean {
    const isTypeParam = [value, bound].some((type) => type.kind === "class" && type.typeParam !== undefined);
    if (!isTypeParam) return isSubtypeOf(bound, value, this.hierarchy);
    return bound.kind !== "wildcard" && this.canCast(this.withoutTypeParam(bound), this.withoutTypeParam(value));
  }

  /** Whether `? extends value` may stand for a type parameter that extends `bound`. */
  private canMeetBound(value: JavaType, bound: JavaType): boolean {
    if (isAssignableStrict(bound, value, this.hierarchy) || isSubtypeOf(value, upperBound(bound), this.hierarchy)) return true;
    if (bound.kind === "wildcard" && bound.isLower && bound.bound !== null) return this.canMeetBound(value, bound.bound);
    const isUnknown = (type: JavaType): boolean => type.kind === "wildcard" || (type.kind === "class" && type.typeParam !== undefined);
    const isInterface = (type: JavaType): boolean => type.kind === "class" && this.hierarchy.isInterface(type.name);
    if (isUnknown(value) ? isUnknown(bound) || !isInterface(bound) : isUnknown(bound) && !isInterface(value)) return false;
    return this.canCast(this.withoutTypeParam(upperBound(bound)), this.withoutTypeParam(value));
  }

  private isKnownClass(name: string): boolean {
    return BUILTIN_TYPES.has(name) || this.ownClassNames.has(name) || this.libraryClassNames.has(name);
  }

  /** The wrapper class of Java or `Number` with this name, unless the learner has a class of the same name. */
  private numberClass(name: string): ClassType | null {
    return this.ownClassNames.has(name) ? null : numberClassNamed(name);
  }

  /** The types in `x.<String>f()` or `new <String>A()`. Java checks them also if the method has no type parameters. */
  private writtenTypeArgs(node: SyntaxNode): readonly JavaType[] | undefined {
    const list = findDirectChild(node, SyntaxKind.TypeArgumentList);
    return list?.children().map((child) => this.resolveTypeArgument(child, this.currentUri, this.currentLineIndex));
  }

  /** A type between `<` and `>` where no `?` may stand. */
  private resolveTypeArgument(node: SyntaxNode, uri: FileUri, lineIndex: LineIndex): JavaType {
    if (node.kind === SyntaxKind.WildcardType) {
      this.diagnostics.push(diagMisplacedWildcard(uri, node.span, lineIndex, node.id));
      return TYPE_ERROR;
    }
    const type = this.resolveTypeNode(node, uri, lineIndex);
    if (type.kind !== "primitive") return type;
    this.diagnostics.push(diagPrimitiveTypeArgument(uri, node.span, lineIndex, type.name, describeType(boxedType(type)), node.id));
    return TYPE_ERROR;
  }

  /** The types between `<` and `>` behind `owner`; `?` cannot stand everywhere. */
  private resolveTypeArgumentList(
    list: SyntaxNode | null,
    owner: string,
    uri: FileUri,
    lineIndex: LineIndex,
    canBeWildcard: boolean,
  ): JavaType[] {
    const args: JavaType[] = [];
    for (const child of list?.children() ?? []) {
      let type: JavaType;
      if (isTypeNodeKind(child.kind) || (child.kind === SyntaxKind.WildcardType && !canBeWildcard)) {
        type = this.resolveTypeArgument(child, uri, lineIndex);
      } else if (child.kind === SyntaxKind.WildcardType) {
        const boundNode = child.children().find((c) => isTypeNodeKind(c.kind));
        const bound = boundNode ? this.resolveTypeArgument(boundNode, uri, lineIndex) : null;
        type = { kind: "wildcard", bound, isLower: findDirectToken(child, TokenKind.SuperKeyword) !== null };
      } else {
        continue;
      }
      const index = args.push(type) - 1;
      this.usedTypeArguments.set(makeNodeKey(uri, child.id), { uri, lineIndex, node: child, type, owner, args, index });
    }
    return args;
  }

  /**
   * The type arguments of the class `node` names, those of the classes around it included; `undefined`
   * if there are none. `?` cannot stand behind `new` or in the type of a superclass (JLS §8.1.4, §15.9).
   * Only behind `new` can `<>` be empty; it stands for the type parameters of the class.
   */
  private resolveTypeArguments(
    node: SyntaxNode,
    uri: FileUri,
    lineIndex: LineIndex,
    place: "type" | "superclass" | "new" = "type",
  ): readonly JavaType[] | undefined {
    const names: string[] = [];
    const lists: (SyntaxNode | null)[] = [];
    for (const element of node.allElements()) {
      if (element instanceof SyntaxToken) {
        if (element.kind === TokenKind.Identifier) lists[names.push(element.text) - 1] = null;
      } else if (element.kind === SyntaxKind.TypeArgumentList && names.length > 0) {
        lists[names.length - 1] = element;
      }
    }
    // For `Chain<String>.Node` first `Chain<String>`, whose types `Node` can use as well.
    let around: readonly JavaType[] | undefined = [];
    let isAroundWritten = false;
    for (const [i, list] of lists.entries()) {
      const owner = this.resolveClassName(names.slice(0, i + 1), uri);
      const isTypeParam = names.length === 1 && this.activeTypeParams.has(owner);
      const outer = isTypeParam ? [] : this.outerOf(owner);
      const expected = this.declarations.get(owner)?.typeParams ?? [];
      const own = this.resolveTypeArgumentList(list, owner, uri, lineIndex, place === "type");
      const isDiamond = place === "new" && list !== null && own.length === 0 && i === lists.length - 1;
      const reportCount = (name: string, count: number): void => {
        this.typeArgumentCounts.push({ uri, lineIndex, node, owner: name, count, isTypeParam });
      };
      if (list !== null && !(isDiamond && expected.length > 0)) reportCount(owner, own.length);

      let outerArgs: readonly JavaType[] | undefined = [];
      if (outer.length > 0) outerArgs = i > 0 ? around : this.outerArgsInReach(node, owner, uri, lineIndex);
      else if (isAroundWritten && this.declarations.has(owner)) {
        this.diagnostics.push(diagStaticMemberOfGeneric(uri, node.span, lineIndex, names[i - 1]!, owner, node.id));
        isAroundWritten = false;
      }
      const isComplete = own.length > 0 || isDiamond || expected.length === 0;
      if (!isComplete && isAroundWritten && list === null) reportCount(owner, 0);
      isAroundWritten ||= list !== null;
      if (outerArgs === undefined && (own.length > 0 || isDiamond) && expected.length > 0) {
        // `Chain.Node<A>` says something about `Node`, but nothing about `Chain` (JLS §4.8).
        reportCount(outer.find((cls) => cls.typeParams.length > 0)!.name, 0);
        outerArgs = Array.from({ length: outerParamCount(outer) }, () => TYPE_ERROR);
      }
      if (this.declarations.has(owner)) {
        while (own.length > expected.length) own.pop();
        while (isComplete && !isDiamond && own.length < expected.length) own.push(TYPE_ERROR);
      }
      around = isComplete && outerArgs !== undefined ? [...(isDiamond ? this.typesOfParams(expected) : own), ...outerArgs] : undefined;
      if (outerArgs !== undefined) own.push(...outerArgs);
    }
    return around !== undefined && around.length > 0 ? around : undefined;
  }

  /** Like `outerArgsAt`; reports `Node` in `static` code of `Chain<T>`, where it has no `T`. */
  private outerArgsInReach(node: SyntaxNode, name: string, uri: FileUri, lineIndex: LineIndex): readonly JavaType[] | undefined {
    const args = this.outerArgsAt(node, name);
    const outOfReach = new Set([...this.outOfReachTypeParams].map((tp) => tp.key));
    // A subclass does not inherit a `private` class, it only sees the one of the class around both.
    const isPrivate = hasModifier(this.declarations.get(name)!.node, TokenKind.PrivateKeyword);
    const isBehindStatic = isPrivate && this.allTypeParamKeys(name).some((key) => outOfReach.has(key));
    if (!isBehindStatic && args?.some((arg) => mentionsTypeParam(arg, outOfReach)) !== true) return args;
    this.diagnostics.push(diagInnerClassInStatic(uri, node.span, lineIndex, name, node.id));
    return args?.map(() => TYPE_ERROR);
  }

  /** Whether `name` is the `T` of a generic class around this `static` code. */
  private isOutOfReach(name: string): boolean {
    return [...this.outOfReachTypeParams].some((tp) => tp.name === name);
  }

  /** Reports the `T` of a generic class in its `static` code. */
  private reportOutOfReach(node: SyntaxNode, name: string, uri: FileUri, lineIndex: LineIndex): boolean {
    if (!this.isOutOfReach(name)) return false;
    this.diagnostics.push(diagTypeParameterInStatic(uri, node.span, lineIndex, name, node.id));
    return true;
  }

  /**
   */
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
          return TYPE_INT;
        case TokenKind.ByteKeyword:
          return TYPE_BYTE;
        case TokenKind.ShortKeyword:
          return TYPE_SHORT;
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
      const name = this.extractTypeReferenceName(node, uri);
      if (name === "") return TYPE_ERROR;
      // Active class/interface generic type parameter (e.g. `ContentType` -> erased bound with `typeParam`)
      const typeParam = this.typeParameterOf(node, name);
      if (typeParam === undefined && this.reportTypeParameter(node, uri, lineIndex)) return TYPE_ERROR;
      const typeArgs = this.resolveTypeArguments(node, uri, lineIndex);
      if (name === "String") return TYPE_STRING;
      if (name === "Object") return TYPE_OBJECT;
      if (typeParam !== undefined) return typeParam.type;
      if (findDirectToken(node, TokenKind.Dot) === null && this.reportOutOfReach(node, name, uri, lineIndex)) return TYPE_ERROR;
      const numberClass = this.numberClass(name);
      if (numberClass !== null) return numberClass;
      if (!this.isKnownClass(name)) {
        this.diagnostics.push(
          isJavaApiClass(name)
            ? diagUnsupportedJavaClass(uri, node.span, lineIndex, name, primitiveTypeForWrapper(name), node.id)
            : diagUnresolvedSymbol(uri, node.span, lineIndex, "Typ", name, node.id),
        );
        return TYPE_ERROR;
      }
      return makeClassType(name, typeArgs, undefined, this.outerOf(name));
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

    const savedTypeParams = this.typeParameterScope();
    this.restoreTypeParameters(this.typeParamsInside.get(cls.name));
    try {
      check();
    } finally {
      this.restoreTypeParameters(savedTypeParams);
    }
  }

  private enterBody(isStatic: boolean, returnType: JavaType, assignableFinals: "static" | "instance" | null = null): void {
    this.currentIsStatic = isStatic;
    this.currentReturnType = returnType;
    this.assignableFinals = assignableFinals;
    this.jumpTargets = [];
    this.isCreatingObject = assignableFinals === "instance";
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
    if (cls.allTypeParams.length > 0 && this.isThrowable(makeClassType(cls.name))) {
      const problem = { kind: "genericThrowable", className: cls.name, isInner: cls.typeParams.length === 0 } as const;
      this.diagnostics.push(diagExceptionProblem(cls.uri, cls.span, lineIndex, problem, cls.nodeId));
    }
    for (const name of [cls.superClassName, ...cls.interfaceNames]) {
      const isLibrary = name !== null && this.classes.get(name)?.uri === INTERFACES_URI;
      if (!isLibrary || isImplementableInterface(displayThrowableName(name))) continue;
      this.diagnostics.push(
        diagUnsupportedSyntax(
          cls.uri, cls.span, lineIndex, `eigene Klassen mit 'implements ${name}'`,
          "Schreibe die Klasse ohne dieses Interface.", cls.nodeId,
        ),
      );
    }
    this.checkOverriding(cls);
    for (const problem of findSealedProblems(cls, this.classes)) this.diagnostics.push(diagNotAllowed(cls.uri, lineIndex, problem));
    /** Methods an object of `cls` still needs a body for. */
    const open: MethodSymbol[] = [];
    const isConcrete = !cls.isInterface && cls.isAbstract !== true;
    const reported = new Set<string>();
    for (const superCls of this.classes.values()) {
      if (!this.isSubtype(cls.name, superCls.name)) continue;
      for (const m of superCls.methods) {
        const sig = methodSignatureKey(m.name, m.params);
        if (m.isStatic || m.isPrivate === true || reported.has(sig)) continue;
        if (superCls.isInterface && PUBLIC_OBJECT_METHODS.has(sig)) continue;
        const target = this.methodResolver.resolve(cls.name, m);
        // Then the method is there but does not fit, which `checkOverriding` has explained.
        if (cls.methods.some((own) => own.uri === cls.uri && this.methodResolver.isNameClash(cls.name, own, m))) continue;
        if (target?.isAbstract === true && !open.some((o) => this.methodResolver.isEquivalent(cls.name, o, m))) open.push(m);
        const hasTarget = target !== null && (hasBody(target) || target.isAbstract !== true);
        const isMissing = isConcrete && !hasTarget;
        const isConflict =
          hasTarget &&
          !this.methodResolver.isInClasses(cls.name, m) &&
          this.methodResolver.interfaceMethods(cls.name, m).length > 1;
        if (!isMissing && !isConflict) continue;
        reported.add(sig);
        this.diagnostics.push(
          diagMissingImplementation(
            cls.uri, cls.span, lineIndex, cls.name, this.displaySignatureSeenFrom(cls.name, m), (target ?? m).className,
            isConflict, cls.nodeId,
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
    if (cls.isInterface && cls.annotations?.includes("FunctionalInterface") === true && (open.length !== 1 || cls.openness === "sealed")) {
      this.diagnostics.push(
        diagNotAllowed(cls.uri, lineIndex, {
          span: cls.span,
          nodeId: cls.nodeId,
          headline: `'${cls.name}' passt nicht zu '@FunctionalInterface'.`,
          message: cls.openness === "sealed" ? "Mit 'sealed' geht das nicht. Lass eines von beiden weg." : `So ein Interface hat genau eine Methode ohne Inhalt, hier ${open.length === 0 ? "gibt es keine" : `sind es ${open.length}`}. Lass die Annotation weg oder ändere die Methoden.`,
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
    const isSub = this.hierarchy;
    const reported = new Set<MethodSymbol>();
    const report = (method: MethodSymbol, inheritedFrom: string, problem: OverridingProblem): void => {
      if (reported.has(method)) return;
      reported.add(method);
      const isOwn = method.className === cls.name;
      const name = problem.kind === "sameErasure" ? this.displayFullSignatureSeenFrom(cls.name, method) : displaySignature(method);
      this.diagnostics.push(
        diagInvalidOverride(
          cls.uri, isOwn ? method.span : cls.span, lineIndex, name, method.className, inheritedFrom, problem,
          isOwn ? method.nodeId : cls.nodeId,
        ),
      );
    };
    const check = (method: MethodSymbol, inherited: Overridden, mayErase: boolean): void => {
      const seen = this.methodResolver.typeSeenFrom(cls.name, method, method.returnType);
      // `<T> T f()` in both classes: the two `T` mean the same.
      const returnType = withTypeParamsOf(seen, method.typeParams ?? [], inherited.typeParams ?? []);
      const problem = findOverridingProblem(cls, method, returnType, inherited, mayErase, isSub);
      if (problem !== null) report(method, inherited.className, problem);
    };
    for (const m of cls.methods) {
      const inherited = this.methodOfObject(cls, m);
      if (inherited !== undefined && m.typeParams !== undefined) {
        report(m, "Object", { kind: "sameErasure", wanted: methodSignatureKey(m.name, m.params) });
      } else if (inherited !== undefined) {
        check(m, inherited, false);
      }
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
    const inherited: MethodSymbol[] = [];
    for (const superCls of this.classes.values()) {
      if (superCls === cls || !this.isSubtype(cls.name, superCls.name)) continue;
      for (const m of superCls.methods) {
        if (m.isPrivate === true || (m.isStatic && superCls.isInterface)) continue;
        const problem = { kind: "sameErasure", wanted: this.displayFullSignatureSeenFrom(cls.name, m) } as const;
        const clash = cls.methods.find((own) => this.methodResolver.isNameClash(cls.name, own, m));
        if (clash !== undefined) report(clash, m.className, problem);
        const method =
          this.methodResolver.findInClasses(cls.name, m) ??
          (m.isStatic ? null : this.methodResolver.resolve(cls.name, m));
        // Of two interfaces that do not know each other, both methods are there.
        const isInherited =
          method === m ||
          (superCls.isInterface &&
            method !== null &&
            this.classes.get(method.className)?.isInterface === true &&
            !this.isSubtype(method.className, m.className));
        if (isInherited) {
          // Two superclasses or interfaces can clash as well.
          const other = inherited.find(
            (o) => this.methodResolver.isNameClash(cls.name, o, m) && this.methodResolver.isNameClash(cls.name, m, o),
          );
          if (other !== undefined && other.className !== m.className) report(other, m.className, problem);
          // `int f(ArrayList<String>)` and `String f(ArrayList)`: no method can take the place of both.
          // Java lets it pass if the direct superclass has one of them with a body.
          const isChecked = (o: MethodSymbol): boolean => !o.isStatic && !(hasBody(o) && o.className === cls.superClassName);
          const misfit = isChecked(m)
            ? inherited.find((o) => isChecked(o) && this.methodResolver.isEquivalent(cls.name, o, m) && !this.fitTogether(cls, [o, m]))
            : undefined;
          if (misfit !== undefined) {
            const [own, wanted] = this.returnTypesSeenFrom(cls, [misfit, m]).map(describeType) as [string, string];
            report(misfit, m.className, { kind: "returnType", own, wanted });
          }
          inherited.push(m);
        }
        if (method !== null && superCls.isInterface) {
          const atRunTime = this.methodResolver.resolveAtRunTime(cls.name, m);
          const visibility = atRunTime === null || atRunTime === method ? "public" : (atRunTime.visibility ?? "public");
          if (visibility !== "public") report(atRunTime!, m.className, { kind: "visibility", needed: "public" });
        }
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
        const isOpen = method.className !== cls.name && !hasBody(method);
        if (isOpen && this.fitTogether(cls, [method, ...this.methodResolver.interfaceMethods(cls.name, m)])) continue;
        // A class that only inherits the method does not always find it in place of the other one.
        const mayErase = method.className === cls.name || (hasBody(method) && hasBody(m) && this.methodResolver.isFoundAtRunTime(cls.name, method, m));
        check(
          method,
          { ...m, returnType: this.methodResolver.typeSeenFrom(cls.name, m, m.returnType) },
          mayErase && this.methodResolver.canReplace(cls.name, method, m) === "erased",
        );
      }
    }
  }

  /** `compareTo(Person)` for a `Person` that implements `Comparable<Person>`. */
  private displaySignatureSeenFrom(className: string, method: MethodSymbol): string {
    return displaySignature(method, this.methodResolver.seenFrom(className, method).params);
  }

  private displayFullSignatureSeenFrom(className: string, method: MethodSymbol): string {
    return displayFullSignature(method, this.methodResolver.seenFrom(className, method));
  }

  /** What the methods, which mean the same one in `cls`, return there. */
  private returnTypesSeenFrom(cls: ClassSymbol, methods: readonly MethodSymbol[]): readonly JavaType[] {
    const names = methods[0]!.typeParams ?? [];
    return methods.map((m) => withTypeParamsOf(this.methodResolver.typeSeenFrom(cls.name, m, m.returnType), m.typeParams ?? [], names));
  }

  /** The method of `Object` with the signature of `method`. An interface only has the public ones (JLS §9.2). */
  private methodOfObject(cls: ClassSymbol, method: MethodSymbol): Overridden | undefined {
    const found = DECLARED_IN_OBJECT.get(methodSignatureKey(method.name, method.params));
    return cls.isInterface && found?.visibility !== "public" ? undefined : found;
  }

  /** Of methods that a class only inherits, one has to fit all others if none replaces them (JLS §8.4.8.3). */
  private fitTogether(cls: ClassSymbol, inherited: readonly MethodSymbol[]): boolean {
    const types = this.returnTypesSeenFrom(cls, inherited);
    const isSub = this.hierarchy;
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
        const call = this.withArguments(ec.nodeId, argNodes, emptyScope, (argTypes) =>
          this.resolveCall(
            cls.constructors,
            (c) => this.constructorSignature(makeClassType(cls.name), c),
            argNodes,
            argTypes,
            ec.span,
            `${cls.name}.${ec.name}`,
            ec.nodeId,
          ),
        );
        if (call) this.setResolvedSymbol(ec.nodeId, { kind: "constructor", symbol: call.symbol, ...call.packing });
      }
    }

    // 2. Field initializers and initializer blocks
    const classScope = this.typeParameterScope();
    for (const { isStatic, code } of cls.initializers) {
      this.enterBody(isStatic, TYPE_VOID, isStatic ? "static" : "instance");
      this.restoreTypeParameters(classScope);
      if (isStatic) this.enterStaticScope();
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
      this.requireAssignable(valueNode, field.type, initType);
      // In this order no chain of constants gets long.
      this.constants.valueOfField(field);
    }

    // 3. Constructors
    this.restoreTypeParameters(classScope);
    for (const ctor of cls.constructors) {
      const called = calledConstructor(ctor)?.keyword ?? null;
      if (called === null) this.checkImplicitSuperCall(cls, ctor);
      if (ctor.bodyNode === null) continue;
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
      if (method.bodyNode === null) continue;
      this.enterBody(method.isStatic, method.returnType);
      this.restoreTypeParameters(classScope);
      if (method.isStatic) this.enterStaticScope();
      for (const tp of method.typeParams ?? []) this.activeTypeParams.set(tp.name, tp);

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
              describeType(method.returnType),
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
        if (!expr) return;
        if (!stmt.hasError || expr.hasError) return this.checkStatementExpression(expr, scope);
        // The parser has already rejected the statement around this expression. Only the types are needed.
        const count = this.diagnostics.length;
        this.checkExpression(expr, scope);
        this.diagnostics.length = count;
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
          this.checkExpressionAt(cond, TYPE_BOOLEAN, scope);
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
          this.checkExpressionAt(cond, TYPE_BOOLEAN, scope);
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
          this.checkExpressionAt(cond, TYPE_BOOLEAN, scope);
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
              this.checkExpressionAt(el, TYPE_BOOLEAN, forScope);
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
        const elemType = iterableNode ? this.elementTypeOfLoop(stmt, iterableNode, iterType) : TYPE_ERROR;

        let declaredType: JavaType = elemType;
        if (typeNode) {
          if (this.isVarType(typeNode)) {
            declaredType = this.checkVarDeclaration(stmt, typeNode) ? typeOfVar(elemType) : TYPE_ERROR;
          } else {
            declaredType = this.resolveTypeNode(typeNode, this.currentUri, this.currentLineIndex);
            for (let d = countTrailingArrayBrackets(stmt); d > 0; d--) declaredType = makeArrayType(declaredType);
            this.requireAssignable(typeNode, declaredType, elemType);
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
        if (this.collectedReturns !== null) {
          if (expr !== null) this.collectedReturns.push({ node: expr, type: this.checkOpen(expr, scope) });
          return;
        }
        if (isErrorType(this.currentReturnType) && expr === null) return;
        if (isVoidType(this.currentReturnType)) {
          if (expr !== null) {
            const actual = this.checkExpression(expr, scope);
            if (!isErrorType(actual)) {
              this.diagnostics.push(
                diagTypeMismatch(this.currentUri, expr.span, this.currentLineIndex, "void", describeType(actual), expr.id),
              );
            }
          }
        } else {
          if (expr === null) {
            this.diagnostics.push(
              diagTypeMismatch(this.currentUri, stmt.span, this.currentLineIndex, describeType(this.currentReturnType), "void", stmt.id),
            );
          } else {
            this.checkExpressionAt(expr, this.currentReturnType, scope);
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
        const type = expr ? this.checkOpen(expr, scope) : TYPE_ERROR;
        const results = this.switchResults.at(-1);
        if (results !== undefined && expr) results.push({ node: expr, type });
        if (results !== undefined) return;
        this.reportMisplaced(stmt, "yield", "outsideSwitchExpression");
        if (expr) this.settle(expr, type);
        return;
      }

      case SyntaxKind.AssertStmt: {
        const [cond, message] = stmt.children();
        if (cond) this.checkExpressionAt(cond, TYPE_BOOLEAN, scope);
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
              diagTypeMismatch(this.currentUri, lock.span, this.currentLineIndex, "Object", describeType(lockType), lock.id),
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
        this.reportException(typeNode, { kind: "typeParameterCaught", name: describeType(type), bound });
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
        type: types.length === 0 || types.some(isErrorType) ? TYPE_ERROR : commonSuperType(types, this.hierarchy),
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

  /** Reports `node` if it is a call without a result. */
  private requireValue(node: SyntaxNode, type: JavaType): void {
    if (!isVoidType(type)) return;
    this.diagnostics.push(
      diagTypeMismatch(this.currentUri, node.span, this.currentLineIndex, "einen Wert", "void", node.id),
    );
  }

  /**
   * Checks the start value of a constant before it is the turn of its class. Messages about it
   * follow later, when the class itself is checked.
   */
  private checkStartValueEarly(field: FieldSymbol, value: SyntaxNode): void {
    if (this.exprTypes.has(makeNodeKey(field.uri, value.id))) return;
    const { currentUri, currentLineIndex, currentClass, currentIsStatic, currentReturnType } = this;
    const { assignableFinals, inInitializer, bodyWithoutReturn, jumpTargets, fallbackDiagnostic } = this;
    const { inConstructorCall, isBehindThisCall, isCreatingObject } = this;
    const messageCount = this.diagnostics.length;
    this.checkClassBodies(this.classes.get(field.className)!, () => {
      this.enterBody(field.isStatic, TYPE_VOID);
      this.checkExpressionFor(value, field.type, new LexicalScope(null));
    });
    this.diagnostics.length = messageCount;
    Object.assign(this, { currentUri, currentLineIndex, currentClass, currentIsStatic, currentReturnType });
    Object.assign(this, { assignableFinals, inInitializer, bodyWithoutReturn, jumpTargets, fallbackDiagnostic });
    Object.assign(this, { inConstructorCall, isBehindThisCall, isCreatingObject });
  }

  /** Type of the values `for (... : iterable)` goes through (JLS §14.14.2). */
  private elementTypeOfLoop(loop: SyntaxNode, iterable: SyntaxNode, type: JavaType): JavaType {
    if (isErrorType(type)) return TYPE_ERROR;
    if (type.kind === "array") return type.element;
    const [iterableName, iteratorName] = [this.interfaceName("Iterable"), this.interfaceName("Iterator")];
    const known = this.captured(type, makeNodeKey(this.currentUri, iterable.id));
    const seen = known.kind === "class" && this.hasInterfaces ? this.asSuper(known, iterableName) : null;
    if (seen === null) {
      const isExamClass = type.kind === "class" && this.classes.get(type.name)?.uri.startsWith("stdlib:") === true;
      this.diagnostics.push(
        diagNotIterable(this.currentUri, iterable.span, this.currentLineIndex, describeType(type), isExamClass ? typeToString(type) : null, iterable.id),
      );
      return TYPE_ERROR;
    }
    const methodOf = (className: string, name: string): MethodSymbol =>
      this.classes.get(className)!.methods.find((m) => m.name === name)!;
    const elementType = withoutCaptures(seen.typeArgs?.[0] ?? TYPE_OBJECT);
    this.setResolvedSymbol(loop.id, {
      kind: "iteration",
      iterator: methodOf(iterableName, "iterator"),
      hasNext: methodOf(iteratorName, "hasNext"),
      next: methodOf(iteratorName, "next"),
      elementType,
    });
    return elementType;
  }

  private reportMismatch(node: SyntaxNode, expected: JavaType, actual: JavaType): void {
    this.diagnostics.push(
      diagTypeMismatch(
        this.currentUri, node.span, this.currentLineIndex, describePlace(expected), describeType(actual), node.id, unknownIn([expected]),
      ),
    );
  }

  /** Reports a value that cannot be stored in a place of type `target` (JLS §5.2); then the result is `false`. */
  private requireAssignable(node: SyntaxNode, target: JavaType, type: JavaType): boolean {
    const fits = this.canGive(node, type, target, isAssignable) || this.isFittingConstant(node, target);
    if (!fits) this.reportMismatch(node, target, type);
    return fits;
  }

  /** `char c = 65`: a constant may go into a smaller type if its value fits (JLS §5.2). */
  private isFittingConstant(node: SyntaxNode, target: JavaType): boolean {
    const small = unboxedType(target);
    const isTypeParam = target.kind === "class" && target.typeParam !== undefined;
    const range = small.kind === "primitive" && !isTypeParam ? CONSTANT_RANGES[small.name] : undefined;
    const constant = range === undefined ? null : this.constants.valueOf(this.currentUri, node);
    if (range === undefined || constant === null) return false;
    const { type, value } = constant;
    if (type !== "int" && type !== "char" && type !== "short" && type !== "byte") return false;
    return value >= range[0] && value <= range[1];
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
    const labels = (switchBlock?.children() ?? []).flatMap((rule) => findDirectChild(rule, SyntaxKind.SwitchLabel)?.children() ?? []);
    // For the values behind `case`, Java does not look at the bound of `T extends Farbe` or `? extends Farbe`.
    const isBounded = type.kind === "class" && [type.typeParam, type.limitOf, type.captured].some((part) => part !== undefined);
    const isAllowed =
      isErrorType(type) ||
      (!(isBounded && labels.length > 0) &&
        (isStringType(type) ||
          [TYPE_INT, TYPE_CHAR, TYPE_BYTE, TYPE_SHORT].some((t) => typesEqual(unboxedType(type), t)) ||
          (type.kind === "class" && this.classes.get(type.name)?.isEnum === true)));
    if (isAllowed) return type;
    const hasTypePattern = labels.some((label) => label.kind === SyntaxKind.TypePattern);
    if (!hasTypePattern) {
      this.diagnostics.push(
        diagTypeMismatch(this.currentUri, selector.span, this.currentLineIndex, "int, char, String oder Enum", describeType(type), selector.id),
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
    // Without its `}`, the block also contains what stands behind the `switch`.
    if (this.damagedFiles.has(this.currentUri)) return;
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
    const isClass = selectorType.kind === "class" && selectorType.typeParam === undefined;
    const selectorClass = isClass ? this.classes.get(selectorType.name) : undefined;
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
    if (!this.requireAssignable(caseExpr, selectorType, caseType)) return;
    if (isErrorType(caseType) || isErrorType(selectorType)) return;
    if (enumCls !== null) {
      if (this.isEnumConstant(caseExpr, enumCls)) return;
      this.diagnostics.push(diagNotEnumConstant(this.currentUri, caseExpr.span, this.currentLineIndex, enumCls.name, caseExpr.id));
    } else if (this.constants.valueOf(this.currentUri, caseExpr) === null) {
      this.diagnostics.push(diagNotConstant(this.currentUri, caseExpr.span, this.currentLineIndex, caseExpr.id));
    }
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
        else results.push({ node: child, type: this.checkOpen(child, ruleScope) });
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
          const inferred =
            initNode.kind === SyntaxKind.ArrayInitializer
              ? TYPE_ERROR
              : scope.whileDeclaring(varName, () => this.checkExpression(initNode, scope));
          if (inferred.kind === "null" || inferred.kind === "void") {
            this.diagnostics.push(
              diagTypeMismatch(this.currentUri, initNode.span, this.currentLineIndex, "konkreter Typ für 'var'", describeType(inferred), initNode.id),
            );
            varType = TYPE_ERROR;
          } else {
            varType = isValidVar ? typeOfVar(settledType(withoutCaptures(inferred))) : TYPE_ERROR;
          }
        }
      } else if (initNode !== null) {
        const initType = scope.whileDeclaring(varName, () => this.checkInitializer(initNode, varType, scope));
        this.requireAssignable(initNode, varType, initType);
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
        const type = describeType(expectedType);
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
      let elemExpected = expectedType.kind === "array" ? expectedType.element : TYPE_ERROR;
      const typeNode = typeNodeOfInitializer(initNode);
      if (typeNode !== undefined && !this.isKnownAtRunTime(elemExpected)) {
        this.reportGenericArray(initNode, elemExpected);
        elemExpected = TYPE_ERROR;
      }
      for (const child of initNode.children()) {
        const childType = this.checkInitializer(child, elemExpected, scope);
        if (elemExpected.kind !== "error") this.requireAssignable(child, elemExpected, childType);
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
    return this.fitToTarget(node, this.checkOpen(node, scope), target);
  }

  /** Checks a value that goes to a place of type `target` and reports it if it does not fit there. */
  private checkExpressionAt(node: SyntaxNode, target: JavaType, scope: LexicalScope): void {
    this.requireAssignable(node, target, this.checkExpressionFor(node, target, scope));
  }

  /**
   * Some expressions depend on the place their value goes to: `c ? a : b` and `switch` may give objects
   * of different classes (JLS §15.25.3, §15.28.1), and `new Name<>` and generic methods find their
   * types there. Returns the type for this place, or `type` if it does not fit.
   */
  private fitToTarget(node: SyntaxNode, type: JavaType, target: JavaType): JavaType {
    if (isErrorType(type)) return type;
    if (node.kind === SyntaxKind.ParenthesizedExpr) {
      return this.setNodeType(node.id, this.fitToTarget(node.children()[0]!, type, target));
    }
    const key = makeNodeKey(this.currentUri, node.id);
    const finish = this.unsettled.get(key);
    if (finish !== undefined) {
      this.unsettled.delete(key);
      return this.setNodeType(node.id, finish(target));
    }
    if (type.kind === "function") return TYPE_ERROR;
    const branches = this.branchesAt(node, type);
    if (branches !== undefined) {
      const fitted = branches.map((b) => this.fitToTarget(b.node, b.type, target));
      const fits = branches.every(
        (b, i) => this.canGive(b.node, fitted[i]!, target, isAssignable) || this.isFittingConstant(b.node, target),
      );
      if (fits) return this.setNodeType(node.id, target);
      return choicesOf(type) === undefined ? type : ({ ...type, choices: fitted } as JavaType);
    }
    const call = this.openCallAt(node);
    return call === undefined ? type : this.setNodeType(node.id, call.complete(target));
  }

  /** The type of an expression with nothing around it that says more about it. */
  private checkExpression(node: SyntaxNode, scope: LexicalScope): JavaType {
    return this.withUnknownTypes(node, this.settle(node, this.checkOpen(node, scope)));
  }

  /** `Comparator.naturalOrder().reversed()` compares objects of a class without a name, so no value fits. */
  private withUnknownTypes(node: SyntaxNode, type: JavaType): JavaType {
    return type.kind === "class" && type.call?.alone != null ? this.captured(type.call.alone, makeNodeKey(this.currentUri, node.id)) : type;
  }

  /** Whether part of `node` still waits for the type of its place. */
  private isUnsettled(node: SyntaxNode): boolean {
    if (this.unsettled.size === 0) return false;
    if (node.kind === SyntaxKind.ParenthesizedExpr) return this.isUnsettled(node.children()[0]!);
    const key = makeNodeKey(this.currentUri, node.id);
    if (this.unsettled.has(key)) return true;
    const isChoice = node.kind === SyntaxKind.TernaryExpr || node.kind === SyntaxKind.SwitchExpr;
    return isChoice && this.branchesOf.get(key)?.some((b) => this.isUnsettled(b.node)) === true;
  }

  /** Checks for good what still waits for its place: there is none. */
  private settle(node: SyntaxNode, type: JavaType): JavaType {
    if (!this.isUnsettled(node)) return type;
    if (node.kind === SyntaxKind.ParenthesizedExpr) {
      return this.setNodeType(node.id, this.settle(node.children()[0]!, type));
    }
    const key = makeNodeKey(this.currentUri, node.id);
    const finish = this.unsettled.get(key);
    if (finish !== undefined) {
      this.unsettled.delete(key);
      return this.setNodeType(node.id, finish(null));
    }
    const settled = this.branchesOf.get(key)!.map((b) => this.settle(b.node, b.type));
    return settled.some(isErrorType) ? this.setNodeType(node.id, TYPE_ERROR) : type;
  }

  /** Checks the arguments of the call `callId`. `resolve` finds out what is called and where the arguments go to. */
  private withArguments<T extends JavaType | ResolvedCall<ConstructorSymbol> | null>(
    callId: number,
    argNodes: readonly SyntaxNode[],
    scope: LexicalScope,
    resolve: (argTypes: readonly JavaType[]) => T,
  ): T {
    const reported = this.diagnostics.length;
    const argTypes = argNodes.map((a) => this.checkOpen(a, scope));
    const result = resolve(argTypes);
    // They wait together with the call.
    if (this.unsettled.has(makeNodeKey(this.currentUri, callId))) return result;
    argNodes.forEach((node, i) => {
      if (!this.isUnsettled(node)) return;
      // Without a method there is no place, but another message says so already.
      const isExplained = this.diagnostics.length > reported || (result !== null && "kind" in result && isErrorType(result));
      if (isExplained) this.fitToTarget(node, argTypes[i]!, TYPE_ERROR);
      else this.settle(node, argTypes[i]!);
    });
    return result;
  }

  /** Runs `check` only to see what comes out of it. */
  private speculate<T>(check: () => T): Attempt<T> {
    return this.attempts.run(this, ["captureCount", "captureIds"], check);
  }

  /** The type of an expression whose place may still change it (see `fitToTarget`). */
  private checkOpen(node: SyntaxNode, scope: LexicalScope): JavaType {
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
        const t = inner ? this.checkOpen(inner, scope) : TYPE_ERROR;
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
        return this.setNodeType(node.id, this.ownType(this.currentClass));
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

      case SyntaxKind.LambdaExpr:
        return this.checkLambda(node, scope);

      case SyntaxKind.MethodRefExpr:
        return this.checkMethodRef(node, scope);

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
    if (isStaticOfEnum && this.isCreatingObject) {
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
    const inLambda = this.lambdaDepth > 0 ? `${field.isStatic ? cls.name : "this"}.${field.name}` : null;
    this.diagnostics.push(diagFieldTooEarly(this.currentUri, node.span, this.currentLineIndex, field.name, inLambda, node.id));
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
    if (scope.isBeingDeclared(name)) {
      const isInLambda = this.lambdaDepth > 0;
      this.diagnostics.push(diagNoValueYet(this.currentUri, node.span, this.currentLineIndex, name, isInLambda, node.id));
      return TYPE_ERROR;
    }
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
        return this.methodResolver.typeSeenFrom(this.currentClass.name, field, field.type);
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
      return numberClassNamed(name) ?? makeClassType(name);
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

  /** The type of `this`, e.g. `Box<T>`. */
  private ownType(cls: ClassSymbol): ClassType {
    return makeClassType(cls.name, cls.allTypeParams.map((tp) => tp.type), undefined, cls.outer);
  }

  /** How to write the type without any type arguments, e.g. `Chain.Node` for `Node` inside of `Chain<T>`. */
  private erasedName(type: JavaType): string {
    if (type.kind === "array") return `${this.erasedName(type.element)}[]`;
    const name = typeToString(type);
    const outer = type.kind === "class" ? (type.outer ?? []) : [];
    return [...outer.map((cls) => cls.name).reverse(), name].join(".");
  }

  /** Where to look for the members of an object: for a `T extends A` in `A`, but without its `private` ones. */
  private receiverType(type: JavaType): JavaType {
    const receiver = this.withoutTypeParam(type);
    return receiver === type || receiver.kind !== "class" ? receiver : { ...receiver, limitOf: () => receiver };
  }

  /** What stands behind `extends` for a type parameter; every other type stays what it is. */
  private withoutTypeParam(type: JavaType): JavaType {
    if (type.kind !== "class" || type.typeParam === undefined) return type;
    return this.withoutTypeParam(this.hierarchy.boundOf(type.typeParam));
  }

  /** Superclass or interface with the types behind its name, e.g. `Box<String>`. */
  private superType(cls: ClassSymbol, name: string | null): JavaType {
    return name === null ? TYPE_OBJECT : makeClassType(name, cls.superTypeArgs.get(name), undefined, this.outerOf(name));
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
    const parents: readonly (SyntaxKind | undefined)[] = [SyntaxKind.MemberAccessExpr, SyntaxKind.CallExpr, SyntaxKind.MethodRefExpr];
    if (parents.includes(node.parent?.kind)) return false;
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
        return keyword.kind === TokenKind.ThisKeyword ? this.ownType(cls) : this.superclassType(cls, node);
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

    const targetType = this.receiverType(this.checkExpression(targetNode, scope));
    const targetSym = this.resolvedSymbols.get(makeNodeKey(this.currentUri, targetNode.id));

    // Built-in static fields / `System.out` & `System.in`
    if (targetSym?.kind === "builtin_class") {
      if (targetSym.className === "System" && memberName === "out") {
        if (node.parent?.kind !== SyntaxKind.MemberAccessExpr && node.parent?.kind !== SyntaxKind.MethodRefExpr) {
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
        return makeClassType(this.inputStreamName());
      }
      const constant = findLibraryConstant(targetSym.className, memberName);
      if (constant !== undefined) {
        this.setResolvedSymbol(node.id, { kind: "static_const", name: `${targetSym.className}.${memberName}`, ...constant });
        return constant.type;
      }
    }

    if (isErrorType(targetType)) return TYPE_ERROR;

    if (targetSym?.kind === "class_ref" && this.classes.get(targetSym.className)?.uri === INTERFACES_URI) {
      const name = `${displayThrowableName(targetSym.className)}.${memberName}` === "Map.Entry" ? this.interfaceName("Entry") : null;
      if (name !== null) {
        this.setResolvedSymbol(node.id, { kind: "class_ref", className: name });
        return makeClassType(name);
      }
    }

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
        return this.memberType(this.captured(targetType, makeNodeKey(this.currentUri, targetNode.id)), field, field.type);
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
    const type = this.withArguments(node.id, argNodes, scope, (argTypes) => this.checkCallWith(node, callee, argNodes, argTypes, scope));
    Object.assign(this, outer);
    return type;
  }

  private checkCallWith(
    node: SyntaxNode,
    callee: SyntaxNode,
    argNodes: readonly SyntaxNode[],
    argTypes: readonly JavaType[],
    scope: LexicalScope,
  ): JavaType {
    // 1. Constructor chaining: `this(...)` or `super(...)`
    if (callee.kind === SyntaxKind.ThisExpr || callee.kind === SyntaxKind.SuperExpr) {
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
      const calledType = isSuper ? this.superType(this.currentClass!, cls.name) : this.ownType(cls);
      const typeArgs = calledType.kind === "class" ? calledType.typeArgs : undefined;
      if (this.reportJavaOnlyOverload(node, `new ${targetClassName}`, cls.constructors, argNodes, argTypes, callee.span, typeArgs)) {
        return TYPE_VOID;
      }
      const constructors = this.usableConstructors(node, cls, callee.span);
      if (constructors === null) return TYPE_VOID;
      const call = this.resolveCall(
        constructors,
        (c) => this.constructorSignature(calledType, c),
        argNodes,
        argTypes,
        callee.span,
        isSuper ? "super" : "this",
        node.id,
      );
      this.setResolvedSymbol(node.id, {
        kind: "ctor_chain",
        kindName: isSuper ? "super" : "this",
        symbol: call?.symbol ?? null,
        ...call?.packing,
      });
      return TYPE_VOID;
    }

    const writtenTypeArgs = this.writtenTypeArgs(callee);

    // 2. Unqualified call: `foo(args)` -> method on current class (or superclass)
    if (callee.kind === SyntaxKind.IdentifierExpr) {
      const nameTok = callee.tokens()[0];
      if (!nameTok) return TYPE_ERROR;
      const methodName = nameTok.text;

      if (this.currentClass !== null) {
        const thisType = this.ownType(this.currentClass);
        const candidates = this.collectMethods(thisType, methodName);
        if (candidates.length > 0 && !this.meansObjectMethod(thisType, methodName, candidates, argNodes, argTypes)) {
          const libraryName = `${candidates[0]!.className}.${methodName}`;
          if (this.reportJavaOnlyOverload(node, libraryName, candidates, argNodes, argTypes, nameTok.span)) {
            return TYPE_ERROR;
          }
          const call = this.resolveCall(
            candidates, (m) => this.methodSignature(thisType, m), argNodes, argTypes, nameTok.span, methodName, node.id,
          );
          if (call !== null) {
            const resolved = call.symbol;
            if (!resolved.isStatic && this.currentIsStatic) {
              this.reportNotInStatic(nameTok.span, "Instanzmethode in static-Kontext", methodName, `${methodName}()`, node.id);
              return TYPE_ERROR;
            }
            this.setResolvedSymbol(node.id, { kind: "method", symbol: resolved, isSuperCall: false, ...call.packing });
            return call.returnType;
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
          const call = this.resolveCall(
            importedCandidates,
            (m) => this.methodSignature(TYPE_OBJECT, m),
            argNodes,
            argTypes,
            nameTok.span,
            methodName,
            node.id,
          );
          if (call !== null) {
            this.setResolvedSymbol(node.id, { kind: "method", symbol: call.symbol, isSuperCall: false, ...call.packing });
            return call.returnType;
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

      const recvType = this.receiverType(this.checkExpression(recvNode, scope));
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

      // Methods of `Integer`, `Double`, ... objects
      if ((isWrapperType(recvType) || isNumberType(recvType)) && recvSym?.kind !== "builtin_class") {
        const typeName = typeToString(recvType);
        const specs = findBuiltinSpecs(WRAPPER_OBJECT_METHODS[typeName] ?? {}, methodName);
        // `d.isNaN(1.5)` means the method of the class `Double`.
        const meansClass =
          specs?.every((spec) => spec.params.length === 0) === true &&
          argTypes.length > 0 &&
          findBuiltinSpecs(STATIC_METHOD_TABLES[typeName] ?? {}, methodName) != null;
        if (specs && !meansClass) {
          return this.checkBuiltinOverloads(node, `${typeName}.${methodName}`, specs, argNodes, argTypes, memberTok.span);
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
        if (candidates.length > 0 && !this.meansObjectMethod(recvType, methodName, candidates, argNodes, argTypes)) {
          if (recvSym?.kind === "class_ref" && !candidates.some((m) => m.isStatic)) {
            this.reportMissingStaticMethod(node, `${recvType.name}.${methodName}`, memberTok.span);
            return TYPE_ERROR;
          }
          const name = `${candidates[0]!.className}.${methodName}`;
          if (this.reportJavaOnlyOverload(node, name, candidates, argNodes, argTypes, memberTok.span)) {
            return TYPE_ERROR;
          }
          const receiver = this.captured(recvType, makeNodeKey(this.currentUri, recvNode.id));
          const call = this.resolveCall(
            candidates,
            (m) => this.methodSignature(receiver, m),
            argNodes,
            argTypes,
            memberTok.span,
            `${typeToString(recvType)}.${methodName}`,
            node.id,
            writtenTypeArgs,
          );
          if (call !== null) {
            const resolved = call.symbol;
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
            this.setResolvedSymbol(node.id, { kind: "method", symbol: target, isSuperCall, ...call.packing });
            return call.returnType;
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
          const isStaticVariant = findBuiltinSpecs(STATIC_METHOD_TABLES[typeToString(recvType)] ?? {}, methodName)?.some(
            (spec) => this.canGiveAll(argNodes, argTypes, spec.params, isAssignable),
          );
          if (isStaticVariant && this.reportStaticCallOnObject(node, recvType, methodName, argNodes, argTypes, memberTok.span)) {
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
    const [first = ""] = dottedName(callee)?.split(".") ?? [];
    if (this.activeTypeParams.has(first) || this.isOutOfReach(first) || (first !== "Assertions" && this.ownClassNames.has(first))) return false;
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
    const typeParamBound = this.activeTypeParams.get(typeNode.text().trim())?.boundName;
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
    const values = [code, message].filter((a) => a !== undefined);
    return this.withArguments(node.id, values, scope, (argTypes) => {
      if (argTypes.some(isErrorType)) return TYPE_ERROR;
      const paramTypes = [run.params[0]!.type, TYPE_STRING].slice(0, Math.max(1, argTypes.length));
      const allTypes = [makeClassType("Class"), ...argTypes];
      const fits = others.length === 0 && this.canGiveAll(values, argTypes, paramTypes, isAssignable);
      // `() -> "text"` as the message is a `Supplier`.
      const isSupplier = others.length === 0 && argTypes[1] !== undefined && isOpenFunction(argTypes[1]);
      if (!fits && !isSupplier && !this.isJavaOnlyOverload("assertThrows", values, argTypes)) {
        // What is wrong inside of the lambda expression says more than its type.
        const reported = this.diagnostics.length;
        if (others.length === 0 && argTypes.some(isOpenFunction)) this.fitArguments(values, argTypes, paramTypes);
        if (this.diagnostics.length > reported) return TYPE_ERROR;
        return this.reportArgumentMismatch(node, `(Class, ${describeType(paramTypes[0]!)})`, allTypes, callee.span);
      }
      if (!fits || this.reportHiddenOverload(node, "assertThrows", [paramTypes], values, argTypes, callee.span)) {
        if (!fits) this.reportUnsupportedOverload(node, "assertThrows", allTypes, callee.span);
        return TYPE_ERROR;
      }
      this.fitArguments(values, argTypes, paramTypes);
      this.setResolvedSymbol(node.id, {
        kind: "assert_throws",
        expected: className,
        isExact: name === "assertThrowsExactly",
        run,
        fail,
      });
      return expected;
    });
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
    const isFromJUnit =
      isJavaApiMethod("Assertions", methodName, "ofClass") &&
      this.staticImportsByUri
        .get(this.currentUri)
        ?.some((i) => i.className === "Assertions" && (i.memberName ?? methodName) === methodName) === true;
    this.diagnostics.push(
      isFromJUnit || isStaticInJava || (isInherited && !this.currentIsStatic)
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
    if (fullName === "String.join") return this.checkJoinCall(node, argNodes, argTypes, span);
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
    type: JavaType,
    methodName: string,
    argNodes: readonly SyntaxNode[],
    argTypes: readonly JavaType[],
    span: TextSpan,
  ): boolean {
    if (this.isOwnClass(type)) return false;
    const className = typeToString(type);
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
      if (this.isJavaOnlyOverload(name, argNodes, argTypes)) {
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
    const [type] = argTypes;
    const isOpen = type !== undefined && (choicesOf(type) !== undefined || (type.kind === "class" && type.openness === "unknown"));
    const variant = isOpen ? this.valueVariant(name, argNodes[0]!, type) : undefined;
    // `print` has variants for `char[]` and `String`, and `null` fits both.
    if (variant === null || (name.startsWith("System.out.") && type?.kind === "null")) {
      return this.reportAmbiguous(node, name, argTypes, span);
    }
    this.setResolvedSymbol(node.id, {
      kind: "builtin_call",
      builtin: name,
      argTypes: variant === undefined ? argTypes : [this.fitToTarget(argNodes[0]!, type!, variant)],
      returnType,
    });
    return returnType;
  }

  /**
   * Which variant of `println` and the like takes a value that depends on its place, e.g. `c ? a : b`;
   * `null` if Java cannot decide. An `int` or an `Integer` fits `int` as well as `Object`.
   */
  private valueVariant(name: ValueMethod, node: SyntaxNode, type: JavaType): JavaType | null {
    if (name.startsWith("IO.")) return TYPE_OBJECT;
    const variants = [TYPE_CHAR, TYPE_INT, TYPE_LONG, TYPE_DOUBLE, TYPE_BOOLEAN, TYPE_CHAR_ARRAY, TYPE_OBJECT];
    if (name !== "String.valueOf") variants.push(TYPE_STRING);
    const strict = variants.filter((variant) => this.canGive(node, type, variant, isAssignableStrict));
    const fitting = strict.length > 0 ? strict : variants.filter((variant) => this.canGive(node, type, variant, isAssignable));
    return fitting.find((a) => fitting.every((b) => isAssignableStrict(b, a, this.hierarchy))) ?? null;
  }

  private reportAmbiguous(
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
        argTypes.map(describeType).join(", "),
        node.id,
      ),
    );
    return TYPE_ERROR;
  }

  /**
   * Parameter lists of `name` that the workshop lacks; next to own classes of the same names, too.
   * `typeArgs`: `String` for `new ArrayList<String>(...)`, which only takes a `Collection<? extends String>`.
   */
  private javaOnlyOverloads(name: string, typeArgs?: readonly JavaType[]): readonly (readonly JavaType[])[] {
    const elements = typeArgs?.map((bound): JavaType => ({ kind: "wildcard", bound, isLower: false }));
    const names = new Map([
      ["Collection", this.interfaceName("Collection")],
      ["Map", this.interfaceName("Map")],
      ["Executable", throwableClassName("Executable", this.ownClassNames)],
      ["InputStream", this.inputStreamName()],
    ]);
    return (JAVA_ONLY_OVERLOADS.get(name) ?? []).map((params) =>
      params.map((param) => (param.kind === "class" && names.has(param.name) ? makeClassType(names.get(param.name)!, elements) : param)),
    );
  }

  private isJavaOnlyOverload(
    name: string,
    argNodes: readonly SyntaxNode[],
    argTypes: readonly JavaType[],
    typeArgs?: readonly JavaType[],
  ): boolean {
    return this.javaOnlyOverloads(name, typeArgs).some((params) => this.canGiveAll(argNodes, argTypes, params, isAssignable));
  }

  /**
   * `text.append(any())`: a call that fits every place, or `null`, chooses among all variants Java has, also
   * those the workshop lacks. Returns `false` if none of them gets in the way of `implemented`.
   */
  private reportHiddenOverload(
    node: SyntaxNode,
    name: string,
    implemented: readonly (readonly JavaType[])[],
    argNodes: readonly SyntaxNode[],
    argTypes: readonly JavaType[],
    span: TextSpan,
  ): boolean {
    const others = this.javaOnlyOverloads(name);
    if (others.length === 0 || !argTypes.some((type) => type.kind === "null" || isOpenEverywhere(type))) return false;
    for (const fits of [isAssignableStrict, isAssignable]) {
      const fitting = [...implemented, ...others].filter((params) => this.canGiveAll(argNodes, argTypes, params, fits));
      if (fitting.length === 0) continue;
      const best = fitting.find((a) => fitting.every((b) => isParamsMoreSpecific(a, b, this.hierarchy)));
      if (best !== undefined && implemented.includes(best)) return false;
      if (best === undefined) this.reportAmbiguous(node, name, argTypes, span);
      else this.reportUnsupportedOverload(node, name, argTypes, span);
      return true;
    }
    return false;
  }

  /**
   * Reports a call to a library class written in Java that only the JDK has a variant for.
   * `candidates` are the workshop's variants. `typeArgs`: see `javaOnlyOverloads`.
   */
  private reportJavaOnlyOverload(
    node: SyntaxNode,
    name: string,
    candidates: readonly (MethodSymbol | ConstructorSymbol)[],
    argNodes: readonly SyntaxNode[],
    argTypes: readonly JavaType[],
    span: TextSpan,
    typeArgs?: readonly JavaType[],
  ): boolean {
    if (!JAVA_ONLY_OVERLOADS.has(name) || candidates.some(({ uri }) => !uri.startsWith("stdlib:"))) return false;
    const implemented = candidates.map(({ params }) => params.map((p) => erasedType(p.type)));
    if (this.reportHiddenOverload(node, name, implemented, argNodes, argTypes, span)) return true;
    if (!this.isJavaOnlyOverload(name, argNodes, argTypes, typeArgs)) return false;
    // `append(Object)` would take a `char[]`, too, but print it differently.
    const isExact = this.javaOnlyOverloads(name).some(
      (params) => params.length === argTypes.length && params.every((param, i) => typesEqual(param, argTypes[i]!)),
    );
    const isImplemented = implemented.some((params) => this.canGiveAll(argNodes, argTypes, params, isAssignable));
    if (!isExact && isImplemented) return false;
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
    const isApplicable = (params: readonly JavaType[]): boolean => this.canGiveAll(argNodes, argTypes, params, isAssignable);
    if (this.reportHiddenOverload(node, name, specs.map((spec) => spec.params), argNodes, argTypes, span)) return TYPE_ERROR;
    if (
      !specs.some((spec) => isApplicable(spec.params)) &&
      this.isJavaOnlyOverload(name, argNodes, argTypes)
    ) {
      this.reportUnsupportedOverload(node, name, argTypes, span);
      return TYPE_ERROR;
    }
    if (
      !specs.some((spec) => isApplicable(spec.params)) &&
      this.reportCharInsteadOfString(node, name, specs, argNodes, argTypes)
    ) {
      return TYPE_ERROR;
    }
    const matched = this.resolveOverload(specs, argNodes, argTypes, (s) => s.params, span, name, node.id);
    if (!matched) return TYPE_ERROR;
    if (matched.builtin === "Math.round" && typesEqual(matched.returnType, TYPE_INT) && this.canBeFloat(argNodes[0]!, argTypes[0]!)) {
      this.reportUnsupportedOverload(node, name, argTypes, span);
      return TYPE_ERROR;
    }
    this.setResolvedSymbol(node.id, {
      kind: "builtin_call",
      builtin: matched.builtin,
      argTypes: matched.params,
      returnType: matched.returnType,
    });
    return matched.returnType;
  }

  /** `c ? any() : 1` in `Math.round(...)`: Java asks the call for a `Float`, which the workshop does not have. */
  private canBeFloat(node: SyntaxNode, type: JavaType): boolean {
    if (node.kind === SyntaxKind.ParenthesizedExpr) return this.canBeFloat(node.children()[0]!, type);
    const branches = this.branchesAt(node, type);
    if (branches !== undefined) return branches.some((b) => this.canBeFloat(b.node, b.type));
    return isOpenEverywhere(type) && this.canGive(node, type, TYPE_FLOAT_OBJECT, isAssignableStrict);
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
        argTypes.map(describeType).join(", "),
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
    const [formatNode, ...valueNodes] = argNodes;
    const formatType = argTypes[0];
    if (formatNode === undefined || formatType === undefined || !this.canBeText(formatNode, formatType)) {
      return this.reportArgumentMismatch(node, "(String, Object...)", argTypes, span);
    }
    /** `format(text, any())` hands over the array itself instead of one value. */
    const isArray = (i: number): boolean =>
      argTypes.length === i + 1 &&
      isOpenEverywhere(argTypes[i]!) &&
      this.canGive(argNodes[i]!, argTypes[i]!, TYPE_OBJECT_ARRAY, isAssignableStrict);
    // Java also has `format(Locale, String, Object...)`.
    const canBeLocale =
      (formatType.kind === "null" || isOpenEverywhere(formatType)) && this.canGive(formatNode, formatType, TYPE_LOCALE, isAssignableStrict);
    if (canBeLocale && argNodes.length > 1 && !isArray(1) && this.canBeText(argNodes[1]!, argTypes[1]!)) {
      if (!isArray(2)) return this.reportAmbiguous(node, builtin, argTypes, span);
      this.reportUnsupportedOverload(node, builtin, argTypes, span);
      return TYPE_ERROR;
    }
    const voidIndex = argTypes.findIndex(isVoidType);
    if (voidIndex >= 0) {
      const argNode = argNodes[voidIndex]!;
      this.diagnostics.push(
        diagTypeMismatch(this.currentUri, argNode.span, this.currentLineIndex, "einen Wert", "void", argNode.id),
      );
      return TYPE_ERROR;
    }
    this.fitArguments([formatNode], [formatType], [TYPE_STRING]);
    // Java turns every value into an object, for a `switch` each case on its own.
    valueNodes.forEach((valueNode, i) => {
      const type = argTypes[i + 1]!;
      if (choicesOf(type) === undefined && !isOpenEverywhere(type)) return;
      this.fitArguments([valueNode], [type], [i === 0 && isArray(1) ? TYPE_OBJECT_ARRAY : TYPE_OBJECT]);
    });
    const typeNow = (argNode: SyntaxNode): JavaType => this.exprTypes.get(makeNodeKey(this.currentUri, argNode.id)) ?? TYPE_ERROR;
    this.setResolvedSymbol(node.id, { kind: "builtin_call", builtin, argTypes: argNodes.map(typeNow), returnType });
    return returnType;
  }

  /** `String.join(delimiter, elements...)` or `String.join(delimiter, listOrArray)`. */
  private checkJoinCall(
    node: SyntaxNode,
    argNodes: readonly SyntaxNode[],
    argTypes: readonly JavaType[],
    span: TextSpan,
  ): JavaType {
    const [delimiter, ...elements] = argTypes;
    const areText = argTypes.map((type, i) => this.canBeText(argNodes[i]!, type));
    const [isDelimiter, ...areElements] = areText;
    const only = elements.length === 1 ? elements[0]! : null;
    const areStrings = areElements.every(Boolean);
    const canBeOnly = (type: JavaType): boolean =>
      only !== null && (only.kind === "null" || isOpenEverywhere(only)) && this.canGive(argNodes[1]!, only, type, isAssignableStrict);
    // Java hands over a single value as an array or an `Iterable` if it can.
    if (isDelimiter === true && canBeOnly(makeClassType(this.interfaceName("Iterable")))) {
      if (canBeOnly(makeArrayType(TYPE_CHAR_SEQUENCE))) return this.reportAmbiguous(node, "String.join", argTypes, span);
      this.reportUnsupportedOverload(node, "String.join", argTypes, span);
      return TYPE_ERROR;
    }
    const listTypes = [makeArrayType(TYPE_STRING), ...(this.isLibraryClass("ArrayList") ? [makeClassType("ArrayList", [TYPE_STRING])] : [])];
    const listType = only === null ? undefined : listTypes.find((type) => this.canGive(argNodes[1]!, only, type, isAssignableStrict));
    const isList = listType !== undefined && !areStrings;
    const lacking = [
      makeArrayType(TYPE_CHAR_SEQUENCE),
      makeClassType(this.interfaceName("Iterable"), [{ kind: "wildcard", bound: TYPE_CHAR_SEQUENCE, isLower: false }]),
    ];
    const isOnlyInJava = only !== null && lacking.some((type) => this.canGive(argNodes[1]!, only, type, isAssignableStrict));
    if (delimiter === undefined || isDelimiter !== true || !(areStrings || isList)) {
      const areTexts = argTypes.map((type, i) => areText[i] === true || this.isStringBuilder(type));
      if (delimiter !== undefined && areTexts[0] === true && (areTexts.every(Boolean) || isList || isOnlyInJava)) {
        this.reportUnsupportedOverload(node, "String.join", argTypes, span);
        return TYPE_ERROR;
      }
      return this.reportArgumentMismatch(node, "(String, String...)", argTypes, span);
    }
    argTypes.forEach((type, i) => {
      this.fitArguments([argNodes[i]!], [type], [i > 0 && isList ? listType : TYPE_STRING]);
    });
    this.setResolvedSymbol(node.id, {
      kind: "builtin_call",
      builtin: "String.join",
      argTypes,
      returnType: TYPE_STRING,
    });
    return TYPE_STRING;
  }

  private canBeText(node: SyntaxNode, type: JavaType): boolean {
    return this.canGive(node, type, TYPE_STRING, isAssignableStrict);
  }

  private isOwnClass(type: JavaType): boolean {
    return type.kind === "class" && this.ownClassNames.has(type.name);
  }

  /** Whether `name` means the workshop's class and not one the learner wrote. */
  private isLibraryClass(name: string): boolean {
    return this.classes.get(name)?.uri.startsWith("stdlib:") ?? false;
  }

  /** A class of Java, whether it is written in Java here or built in. */
  private isLibraryType(type: JavaType): boolean {
    return !this.ownClassNames.has(typeToString(type));
  }

  private isStringBuilder(type: JavaType): boolean {
    return type.kind === "class" && type.name === "StringBuilder" && this.isLibraryClass(type.name);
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
        `(${argTypes.map(describeType).join(", ")})`,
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
    argNodes: readonly SyntaxNode[],
    argTypes: readonly JavaType[],
  ): boolean {
    const index = argTypes.findIndex((argType, i) => {
      if (argType.kind !== "primitive" || argType.name !== "char") return false;
      const withText = argTypes.map((type, j) => (j === i ? TYPE_STRING : type));
      return specs.some((spec) => this.canGiveAll(argNodes, withText, spec.params, isAssignable));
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
      !this.isOwnClass(recvType) &&
      (!isOnClass || isStaticInJava) &&
      this.isJavaOnlyOverload(overloadName, argNodes, argTypes)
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
      if (this.reportStaticCallOnObject(node, recvType, methodName, argNodes, argTypes, span)) return;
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

  /** `I` for a method of `I` in an `A & I`. */
  private partWith(receiver: ClassType, member: Member): ClassType {
    if (receiver.alsoIs === undefined) return receiver;
    return typeWithMembersOf(receiver, member.className, (sub, sup) => this.isSubtype(sub, sup)) ?? receiver;
  }

  /** `Box` without type arguments: its methods and fields have none either (JLS §4.8). */
  private isRawMember(receiver: JavaType, member: Member): boolean {
    if (receiver.kind !== "class" || member.isStatic === true) return false;
    const hasTypeParams = (name: string): boolean => (this.classes.get(name)?.allTypeParams.length ?? 0) > 0;
    const { name, typeArgs } = this.partWith(receiver, member);
    return (
      (typeArgs === undefined && hasTypeParams(name) && hasTypeParams(member.className)) ||
      this.methodResolver.isRawFor(name, member)
    );
  }

  /** Gives every `?` of an object a type of its own that nothing else has (JLS §5.1.10). */
  private captured(type: JavaType, place?: string): JavaType {
    if (type.kind !== "class") return type;
    if (type.alsoIs !== undefined) {
      const [first, ...alsoIs] = allTypesOf(type).map((t, i) => this.captured(t, place === undefined ? undefined : `${place}.${i}`));
      return withInterfaces(first as ClassType, alsoIs as ClassType[]);
    }
    // Between `? super Number` and `T extends Number` is only `Number`.
    const { typeArgs: args } = this.withLimits(type);
    if (!args?.some((arg) => arg.kind === "wildcard")) return args === type.typeArgs ? type : { ...type, typeArgs: args! };
    const typeParams = this.classes.get(type.name)?.allTypeParams ?? [];
    const capture = (arg: JavaType, bound: JavaType, id: number): JavaType => {
      // Another `?` only means that the call this type comes from still looks for the type there.
      if (arg.kind !== "wildcard" || (type.openness !== undefined && !isDeclaredUnknown(type, id - first))) return arg;
      const own = arg.isLower || arg.bound === null ? TYPE_OBJECT : arg.bound;
      const isLess = !isAssignableStrict(bound, own, this.hierarchy) && isAssignableStrict(own, bound, this.hierarchy);
      const upper = isLess ? bound : own;
      if (upper.kind !== "class" && upper.kind !== "array") return upper;
      const wildcard: JavaType = { kind: "wildcard", bound: arg.bound, isLower: arg.isLower };
      return { ...upper, captured: { id, upper, lower: arg.isLower ? arg.bound : null, wildcard } };
    };
    const key = place === undefined ? null : `${place} ${typeKey(type)}`;
    const known = key === null ? undefined : this.captureIds.get(key);
    const first = known ?? this.captureCount + 1;
    if (known === undefined) this.captureCount += args.length;
    if (key !== null) this.captureIds.set(key, first);
    // The bound may name other type parameters or the type itself, as in `T extends Comparable<T>`.
    let types: ReadonlyMap<string, JavaType> = new Map(typeParams.map((tp) => [tp.key, erasedType(tp.bound)]));
    const captureAll = (): readonly JavaType[] =>
      args.map((arg, i) => capture(arg, substituteTypeParams(typeParams[i]?.bound ?? TYPE_OBJECT, types), first + i));
    for (const _ of typeParams) types = new Map(captureAll().map((arg, i) => [typeParams[i]?.key ?? "", arg]));
    const typeArgs = captureAll();
    return { ...type, typeArgs };
  }

  /**
   * `captured` for the value of `node`, which has one type no matter how often it is asked for: when
   * Java looks for the types of a call, when it chooses a method and when the value goes to its place.
   */
  private capturedValue(node: SyntaxNode, type: JavaType): JavaType {
    if (node.kind === SyntaxKind.ParenthesizedExpr) return this.capturedValue(node.children()[0]!, type);
    const key = makeNodeKey(this.currentUri, node.id);
    const branches = this.branchesAt(node, type);
    if (branches === undefined) return this.capturedResult(type, key);
    // Every branch gives its value to the place on its own (JLS §15.25.3).
    return { ...type, choices: branches.map((b) => this.capturedValue(b.node, b.type)) } as JavaType;
  }

  /** `capturedValue` for what a function gives: Java leaves a type without a name as it is there. */
  private capturedOutside(node: SyntaxNode, type: JavaType, isTyped = false): JavaType {
    if (captureOf(type) !== undefined) return type;
    const captured = this.capturedValue(node, type);
    if (!isTyped || type.kind !== "class" || captured.kind !== "class" || type.otherViews !== undefined || !hasQuestion(type)) return captured;
    const value = withoutParentheses(node);
    const called = this.resolvedSymbols.get(makeNodeKey(this.currentUri, value.id));
    // Java does so for `lists[0]` and for a call that finds its types by its arguments.
    const isLeft = value.kind === SyntaxKind.ArrayAccessExpr || (called?.kind === "method" && (called.symbol.typeParams?.length ?? 0) > 0);
    return isLeft ? { ...captured, keepsQuestion: true } : captured;
  }

  /** `captured` for what a call gives. A `T` that turned out to be a type without a name stays just that. */
  private capturedResult(type: JavaType, place: string): JavaType {
    const isUnnamed = (type.kind === "class" || type.kind === "array") && type.result !== undefined && captureOf(type) !== undefined;
    return isUnnamed ? type : this.captured(type, place);
  }

  /** What `type` in `member` means for the object, e.g. `String` for `T` in a `Box<String>`. */
  private typeInObject(receiver: JavaType, member: Member, type: JavaType, isPlace = false): JavaType {
    // `int` and `String` mean the same for all objects.
    if (receiver.kind !== "class" || isPlainType(type)) return type;
    if (this.isRawMember(receiver, member)) return erasedType(type);
    const owner = this.partWith(receiver, member);
    const cls = this.classes.get(owner.name);
    const seen = this.methodResolver.typeSeenFrom(owner.name, member, type);
    const { typeArgs } = this.withLimits(owner);
    if (cls === undefined || cls.allTypeParams.length === 0 || typeArgs === undefined) return seen;
    const inObject = (arg: JavaType, key: string): JavaType => {
      if (arg.kind !== "wildcard") return isPlace ? withFixedUnknowns(arg) : arg;
      if (!isPlace) return { ...arg, origin: arg.origin ?? key };
      return { ...arg, fixed: key, ...(arg.isLower && arg.bound !== null ? { bound: withFixedUnknowns(arg.bound) } : {}) };
    };
    return substituteTypeParams(seen, new Map(cls.allTypeParams.map(({ key }, i) => [key, inObject(typeArgs[i] ?? TYPE_ERROR, key)])));
  }

  /** The type of a value read from the object; of `? extends A` only `A` is known. */
  private memberType(receiver: JavaType, member: Member, type: JavaType): JavaType {
    return this.readableType(this.typeInObject(receiver, member, type));
  }

  private readableType(type: JavaType): JavaType {
    if (type.kind === "array") return makeArrayType(this.readableType(type.element));
    const read = upperBound(type);
    return type.kind === "wildcard" && read.kind === "class" ? { ...read, limitOf: type.limit ?? (() => read) } : read;
  }

  private paramTypes(receiver: JavaType, method: MethodSymbol): readonly JavaType[] {
    return method.params.map((p) => this.typeInObject(receiver, method, p.type, true));
  }

  private methodSignature(receiver: JavaType, method: MethodSymbol): CallSignature {
    return {
      typeParams: this.isRawMember(receiver, method)
        ? []
        : (method.typeParams ?? []).map((tp) => ({ ...tp, bound: this.typeInObject(receiver, method, tp.bound) })),
      params: this.paramTypes(receiver, method),
      returnType: this.typeInObject(receiver, method, method.returnType),
      isVarargs: method.isVarargs === true,
      throws: this.throwsInObject(receiver, method),
    };
  }

  /**
   * What `method` announces when called on the object. If the type inherits it from several places,
   * only what all of them announce (JLS §9.9, §15.12.2.5).
   */
  private throwsInObject(receiver: JavaType, method: MethodSymbol): readonly JavaType[] {
    if (method.throws === undefined || receiver.kind !== "class") return [];
    const declarations = classNamesOf(receiver).flatMap((name) => this.methodResolver.declarationsOf(name, method));
    const clauses = declarations.map((m) =>
      (m.throws ?? []).map((type) =>
        this.memberType(receiver, m, withTypeParamsOf(type, m.typeParams ?? [], method.typeParams ?? [])),
      ),
    );
    return commonThrows(clauses, (sub, sup) => isAssignableStrict(sup, sub, this.hierarchy));
  }

  private constructorSignature(type: JavaType, ctor: ConstructorSymbol): CallSignature {
    const params = ctor.params.map((p) => this.typeInObject(type, ctor, p.type, true));
    const throws = (ctor.throws ?? []).map((t) => this.memberType(type, ctor, t));
    return { typeParams: [], params, returnType: type, isVarargs: ctor.isVarargs === true, throws };
  }

  /** The methods with this name that can be called on the object from here, without overridden ones. */
  private collectMethods(receiver: JavaType, methodName: string): readonly MethodSymbol[] {
    if (receiver.kind !== "class") return [];
    const names = classNamesOf(receiver);
    // `private` methods depend on the class the call is in, and a `T extends Box` does not have those of `Box`.
    const isItself = isClassItself(receiver);
    const key = `${methodName} ${isItself ? (this.currentClass?.name ?? "") : "?"}`;
    const owner = names.join(" & ");
    const remembered = this.collectedMethods.get(owner)?.get(key);
    if (remembered !== undefined) return remembered;
    let isForAllTypeArgs = true;
    const result: MethodSymbol[] = [];
    const visited = new Set<string>();
    // In an `A & I`, each method has its own type to be seen from.
    const isSame = (a: MethodSymbol, b: MethodSymbol): boolean => {
      if (names.length === 1) return this.canStandFor(receiver.name, a, b) || this.canStandFor(receiver.name, b, a);
      const [own, other] = [this.paramTypes(receiver, a), this.paramTypes(receiver, b)];
      return own.length === other.length && own.every((type, i) => typesEqual(type, other[i]!));
    };
    const queue = [...names];
    while (queue.length > 0) {
      const curName = queue.shift()!;
      if (visited.has(curName)) continue;
      visited.add(curName);
      const cur = this.classes.get(curName);
      if (cur === undefined) continue;
      for (const m of cur.methods) {
        if (m.name !== methodName) continue;
        // Subclasses inherit neither `private` methods nor the `static` ones of an interface (JLS §8.4.8).
        const isOwn = curName === receiver.name && isItself;
        if (!isOwn && (m.isPrivate === true || (cur.isInterface && m.isStatic))) continue;
        if (m.isPrivate === true && !this.canAccessPrivate(curName)) continue;
        // `String toString();` in an interface adds nothing to the method every object has (JLS §9.2).
        if (cur.isInterface && !hasBody(m) && PUBLIC_OBJECT_METHODS.has(methodSignatureKey(m.name, m.params))) continue;
        const index = result.findIndex((o) => isSame(o, m));
        const known = result[index];
        if (known === undefined) {
          result.push(m);
        } else if (this.isSubtype(curName, known.className) || this.hidesDefault(receiver.name, m, known)) {
          result[index] = m;
        } else {
          isForAllTypeArgs = false;
          if (this.isPreferred(receiver, m, known)) result[index] = m;
        }
      }
      if (cur.superClassName !== null) queue.push(cur.superClassName);
      for (const iface of cur.interfaceNames) queue.push(iface);
    }
    if (this.areClassesComplete && isForAllTypeArgs) {
      const ofClass = this.collectedMethods.get(owner) ?? new Map<string, readonly MethodSymbol[]>();
      this.collectedMethods.set(owner, ofClass.set(key, result));
    }
    return result;
  }

  /** Whether an object of class `className` has `method` instead of `other`. A class does not get rid of a method through an interface. */
  private canStandFor(className: string, method: MethodSymbol, other: MethodSymbol): boolean {
    const how = this.methodResolver.canReplace(className, method, other);
    return how === "same" || (how === "erased" && (!this.isFromInterface(method) || this.isFromInterface(other)));
  }

  private isFromInterface(method: Pick<MethodSymbol, "className">): boolean {
    return this.classes.get(method.className)?.isInterface === true;
  }

  /** A method of a superclass counts more than one of an interface (JLS §8.4.8), however far up it is. */
  private hidesDefault(className: string, method: MethodSymbol, known: MethodSymbol): boolean {
    return !this.isFromInterface(method) && this.isFromInterface(known) && hasBody(method) && this.canStandFor(className, method, known);
  }

  /** Two unrelated types declare the same method; code in a class counts, then the more exact return type (JLS §15.12.2.5). */
  private isPreferred(receiver: JavaType, method: MethodSymbol, known: MethodSymbol): boolean {
    if (this.isSubtype(known.className, method.className)) return false;
    const [isOwnCode, isKnownCode] = [method, known].map((m) => hasBody(m) && !this.classes.get(m.className)?.isInterface);
    if (isOwnCode !== isKnownCode) return isOwnCode === true;
    const own = this.memberType(receiver, method, method.returnType);
    const other = this.memberType(receiver, known, known.returnType);
    return canReplaceReturnType(own, other, this.hierarchy) && !canReplaceReturnType(other, own, this.hierarchy);
  }

  /** None of the class' own methods fits the call as well as the one from `Object`, e.g. next to `equals(Punkt p)`. */
  private meansObjectMethod(
    receiver: JavaType,
    methodName: string,
    candidates: readonly MethodSymbol[],
    argNodes: readonly SyntaxNode[],
    argTypes: readonly JavaType[],
  ): boolean {
    const specs = findBuiltinSpecs(OBJECT_METHODS, methodName);
    if (!specs || argTypes.some(isErrorType)) return false;
    for (const fits of [isAssignableStrict, isAssignable]) {
      if (candidates.some((m) => this.canGiveAll(argNodes, argTypes, this.paramTypes(receiver, m), fits))) return false;
      if (specs.some((spec) => this.canGiveAll(argNodes, argTypes, spec.params, fits))) return true;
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

  /**
   * `<T extends Exception> void run() throws T`: without anything said about `T`, Java takes a
   * `RuntimeException` (JLS §18.1.3, §18.4). `javac` does not do so behind `new Name<>`.
   */
  private thrownTypeParams({ throws, isDiamond }: CallSignature): ThrownTypeParams | null {
    const keys = throws.flatMap((t) => (t.kind === "class" && t.typeParam !== undefined ? [t.typeParam] : []));
    if (keys.length === 0 || isDiamond === true) return null;
    return { keys, unchecked: makeClassType(this.throwableName("RuntimeException")) };
  }

  /** What a call needs of `signature` for these arguments; `null` if their number does not fit. */
  private instantiate(
    signature: CallSignature,
    argTypes: readonly JavaType[],
    target: JavaType | null,
    isExpanded: boolean,
    typeArgs?: readonly JavaType[],
    isForChoice = false,
  ): InstantiatedCall | null {
    const keys = new Set(signature.typeParams.map((tp) => tp.key));
    // What a lambda expression gives is not known yet.
    const mayMention = argTypes.some(isOpenFunction) && [...keys].some((key) => !key.endsWith("'"));
    if (mayMention || [...argTypes, ...(target === null ? [] : [target])].some((type) => mentionsTypeParam(type, keys))) {
      // `new Pair<>(b, a)` inside of `Pair<A, B>`: the `A` it looks for is not the `A` of the values.
      return this.instantiate(withOwnTypeParams(signature), argTypes, target, isExpanded, typeArgs, isForChoice);
    }
    const { typeParams, returnType } = signature;
    const params = isExpanded ? expandVarargs(signature.params, argTypes.length) : signature.params;
    if (params === null || params.length !== argTypes.length) return null;
    const last = signature.params.at(-1) ?? TYPE_ERROR;
    if (typeParams.length === 0) {
      return {
        params, last, returnType, throws: signature.throws, call: null, result: null, limits: [], isVague: false, openness: null, outside: null, guesses: params.map(() => null),
      };
    }
    // `Main.<String, Integer>one("a")` cannot mean a method with one type parameter (JLS §15.12.2.1).
    if (typeArgs !== undefined && typeArgs.length !== typeParams.length) return null;
    const inferred: InferredTypes =
      typeArgs !== undefined
        ? { types: new Map(typeParams.map((tp, i) => [tp.key, typeArgs[i]!])), openness: null, openParams: new Map(), vague: new Set(), guessed: new Set(), unnamed: new Set() }
        : inferTypeArgs(typeParams, params, argTypes.map(usableType), returnType, target, this.hierarchy, this.thrownTypeParams(signature), isForChoice);
    const { types, openness, openParams, vague, guessed, partlyGuessed, unnamed, intersections, unsolved } = inferred;
    const withoutNames = new Map([...types].map(([key, type]) => [key, unnamed.has(key) ? ({ kind: "wildcard", bound: type, isLower: false } as const) : type]));
    const alone = unnamed.size === 0 ? null : substituteTypeParams(returnType, withoutNames);
    const isNamed = alone?.kind !== "class" || alone.typeArgs === undefined;
    // Only the arguments ask for the types a mixed one has, so other calls among them fit any mixture.
    const mixed = inferred.mixed ?? new Set<string>();
    const open = new Set([...guessed, ...mixed]);
    const placeFor = (p: JavaType, arg: JavaType): JavaType =>
      substituteTypeParams((choicesOf(arg) ?? [arg]).some((t) => t.kind === "function") ? p : withoutGuesses(p, mixed), inferred.forArguments ?? types);
    const values = inferred.values ?? [];
    const limit = typeArgs === undefined ? withoutQuestions(returnType, keys) : returnType;
    const isFromCall = (t: JavaType): boolean =>
      (t.kind === "class" || t.kind === "array") && (t.openness === "adjustable" || t.result?.isInferred === true || t.otherViews !== undefined);
    // For an `ArrayList<? extends T>`, Java needs to know the `T` at once, except if it comes from another call.
    const isInside = returnType.kind === "class" && returnType.typeArgs !== undefined && (limit === returnType || argTypes.some(isFromCall));
    // `run(sameList(dogs), Function.identity())` gives back what the inner call gives.
    const isFromInner = (value: JavaType): boolean => argTypes.some((t) => isFromCall(t) && typeKey(t) === typeKey(value));
    // `ArrayList<Dog>` for the `ArrayList<? extends T>` that `view(dogs)` gives, and nothing certain if `T` is still open.
    const isVague = (key: string): boolean => {
      const sources = argTypes.filter((_, i) => mentionsTypeParam(params[i]!, new Set([key])));
      return vague.has(key) || (sources.length > 0 && sources.every(isVagueType));
    };
    // Java does not look at such a lambda expression yet when it needs a type for the `T` in `? extends T`.
    const limits = new Map([...types].map(([key, type]) => [key, isVague(key) ? erasedType(typeParams.find((tp) => tp.key === key)!.bound) : type]));
    // `box.list = new ArrayList<>()` for a `Box<?>` makes a list for exactly the values of this box.
    const valueOf = (type: JavaType): JavaType => (type.kind === "wildcard" && type.fixed !== undefined ? upperBound(type) : type);
    return {
      result: { values, isInferred: isInside || values.some((t) => resultOf(t)?.isInferred === true || isFromInner(t)) },
      call:
        returnType.kind === "class" && returnType.typeArgs !== undefined
          ? { declared: returnType, alone: isNamed ? null : alone, isUnnamed: !isNamed, openness: openParams, vague }
          : (inferred.call ?? null),
      params: params.map((p, i) => placeFor(p, argTypes[i]!)),
      last: substituteTypeParams(last, types),
      returnType: this.readableType(substituteTypeParams(returnType, types)),
      throws: signature.throws.map((t) => this.readableType(substituteTypeParams(t, types))),
      limits: limit === returnType ? [] : [{ type: this.readableType(substituteTypeParams(limit, limits)), isForInference: true }],
      isVague: typeParams.some(({ key }) => mentionsTypeParam(returnType, new Set([key])) && isVague(key)),
      openness,
      outside:
        typeParams.find(
          (tp) =>
            unsolved?.has(tp.key) === true ||
            (intersections?.has(tp.key) !== true &&
              !isAssignableStrict(leastBound(substituteTypeParams(tp.bound, types)), valueOf(types.get(tp.key)!), this.hierarchy)),
        ) ?? null,
      guesses: params.map((p) => {
        if (mentionsTypeParam(p, open)) return substituteTypeParams(withoutGuesses(p, open), types);
        return (p.kind === "class" && p.typeParam !== undefined ? partlyGuessed?.get(p.typeParam) : null) ?? null;
      }),
    };
  }

  /**
   * The arguments that decide whether a method fits. A lambda expression for a parameter of type `T`
   * does not: only the place of the result says what `T` is (JLS §15.12.2.1).
   */
  private decidingTypes(
    { typeParams, params }: CallSignature,
    argTypes: readonly JavaType[],
    isExpanded: boolean,
    typeArgs?: readonly JavaType[],
  ): readonly JavaType[] {
    if (typeArgs !== undefined || typeParams.length === 0) return argTypes;
    const wantedTypes = isExpanded ? expandVarargs(params, argTypes.length) : params;
    return argTypes.map((type, i) => {
      const wanted = wantedTypes?.[i];
      const isOwn = wanted?.kind === "class" && typeParams.some((tp) => tp.key === wanted.typeParam);
      if (isOwn && isOpenFunction(type)) return TYPE_NULL;
      // `c ? x -> x : f.andThen(g)`: the type of the call is not known yet either.
      const choices = choicesOf(type);
      if (choices?.some((t) => t.kind === "function" && t.paramTypes === null) !== true) return type;
      return { ...type, choices: choices.filter((t) => t.kind !== "class" || t.openness === undefined) } as JavaType;
    });
  }

  /**
   * Finds the method or constructor a call means. If Java may see a value as another type than the
   * workshop (see `OtherView`) and would then take another method, that is reported.
   */
  private resolveCall<T extends MethodSymbol | ConstructorSymbol>(
    candidates: readonly T[],
    signatureOf: (candidate: T) => CallSignature,
    argNodes: readonly SyntaxNode[],
    givenTypes: readonly JavaType[],
    span: TextSpan,
    displayName: string,
    nodeId: number,
    typeArgs?: readonly JavaType[],
  ): ResolvedCall<T> | null {
    const resolve = (types: readonly JavaType[], nodes: readonly (SyntaxNode | undefined)[], isTrial: boolean): ResolvedCall<T> | null =>
      this.resolveWith(candidates, signatureOf, nodes, types, span, displayName, nodeId, typeArgs, isTrial);
    // Only what a lambda expression gives for the types of this call says how else Java may see that.
    const viewsInside = new Map<JavaType, readonly OtherView[]>();
    const onlyKnown = givenTypes.map(onlyKnownOf);
    const watched = givenTypes.map((type): JavaType => {
      if (type.kind !== "function") return type;
      const resultsFor = (params: readonly JavaType[]): readonly JavaType[] => {
        const results = type.resultsFor(params);
        onlyKnown.push(...results.map(onlyKnownOf));
        const views = [viewsInside.get(type) ?? [], ...results.map((result) => otherViewsOf(result, true))];
        viewsInside.set(type, views.reduce((most, own) => (own.length > most.length ? own : most)));
        return results;
      };
      return { ...type, resultsFor };
    });
    const found = resolve(watched, argNodes, false);
    if (found === null) return null;
    const call = { ...found, returnType: withOnlyKnown(found.returnType, onlyKnown.find((param) => param !== undefined)) };
    const isGeneric = typeArgs === undefined && candidates.some((c) => signatureOf(c).typeParams.length > 0);
    const trials = givenTypes.flatMap((type, place): Trial[] => {
      if (type.kind === "function") {
        return (viewsInside.get(type) ?? []).map(({ isForInference }, i) => ({
          types: givenTypes.with(place, this.withOtherResult(type, i)), nodes: argNodes, place, isForInference,
        }));
      }
      // The code itself only says what the workshop sees.
      const nodes = argNodes.map((node, i) => (i === place ? undefined : node));
      return otherViewsOf(type, isGeneric).map((view) => ({
        types: givenTypes.with(place, view.type), nodes, place, isForInference: view.isForInference,
      }));
    });
    // All values at once: in `pick(c ? view(dogs) : dogs, view(dogs))`, Java may see each one another way.
    const [one, ...others] = trials.filter((trial, i) => trials.findIndex((other) => other.place === trial.place) === i);
    if (one !== undefined && others.length > 0) {
      const both = (a: Trial, b: Trial): Trial => ({
        types: a.types.with(b.place, b.types[b.place]!),
        nodes: a.nodes.with(b.place, b.nodes[b.place]),
        place: -1,
        isForInference: a.isForInference && b.isForInference,
      });
      trials.push(others.reduce(both, one));
    }
    const own = otherViewsOf(call.returnType, true);
    const views = [...own];
    for (const { types, nodes, place, isForInference } of trials) {
      const other = this.speculate(() => resolve(types, nodes, true)).result;
      if (other === null) continue;
      if (other.symbol !== call.symbol) {
        // Java does so for one unknown type only: `pair(view(dogs), view(dogs))` takes two different lists.
        if (place < 0 && isForInference) continue;
        const args = givenTypes.map(describeType).join(", ");
        this.diagnostics.push(diagOverloadUnsure(this.currentUri, span, this.currentLineIndex, displayName, args, nodeId));
        return null;
      }
      // To `view(view(dogs))`, the unknown type of the inner list is one like any other.
      if (isForInference && own.length > 0) continue;
      const { otherViews = [], ...type } = other.returnType as ClassType;
      views.push({ type, isForInference: false }, ...otherViews);
    }
    const viewKey = (type: JavaType): string => {
      const result = resultOf(type);
      return [type, ...(result === null || result.values.length < 2 ? [] : result.values)].map(typeKey).join() + (result?.isInferred === true);
    };
    const known = new Set([viewKey(call.returnType)]);
    // The type of a call that is still open does not say yet what fits.
    const isNew = ({ type }: OtherView): boolean =>
      (type.kind === "class" && type.call !== undefined) || (!known.has(viewKey(type)) && known.add(viewKey(type)).size > 0);
    const otherViews = views.filter(isNew).slice(0, MAX_OTHER_VIEWS);
    return otherViews.length === 0 ? call : { ...call, returnType: { ...call.returnType, otherViews } as JavaType };
  }

  /** `source` if Java sees each of its results as the other type `index` of `otherViewsOf`. */
  private withOtherResult(source: FunctionType, index: number): FunctionType {
    const { paramTypes } = source;
    const resultsFor = (params: readonly JavaType[]): readonly JavaType[] =>
      source.resultsFor(params).map((result) => otherViewsOf(result, true)[index]?.type ?? result);
    const suits = (target: JavaType): boolean => {
      if (paramTypes === null || source.suits(target)) return source.suits(target);
      const signature = this.functional.signatureOf(target, paramTypes);
      return (
        signature?.params.length === paramTypes.length &&
        paramTypes.every((param, i) => sameType(param, signature.params[i]!)) &&
        resultsFor(signature.params).every((result) => isAssignable(signature.returnType, result, this.hierarchy))
      );
    };
    return { ...source, suits, resultsFor };
  }

  /**
   * Finds the method or constructor a call means: first without boxing, then with it, at last with
   * any number of values for a parameter like `int... values` (JLS §15.12.2). `isTrial`: only to see
   * which one that would be and what it gives.
   */
  private resolveWith<T extends MethodSymbol | ConstructorSymbol>(
    candidates: readonly T[],
    signatureOf: (candidate: T) => CallSignature,
    argNodes: readonly (SyntaxNode | undefined)[],
    givenTypes: readonly JavaType[],
    span: TextSpan,
    displayName: string,
    nodeId: number,
    typeArgs: readonly JavaType[] | undefined,
    isTrial: boolean,
  ): ResolvedCall<T> | null {
    const callKey = makeNodeKey(this.currentUri, nodeId);
    const argTypes = givenTypes.map((type, i) =>
      argNodes[i] === undefined ? this.captured(type, `${callKey} ${i}`) : this.capturedValue(argNodes[i], type),
    );
    const signatures = new Map<T, CallSignature>();
    const signatureFor = (candidate: T): CallSignature => {
      const signature = signatures.get(candidate) ?? signatureOf(candidate);
      signatures.set(candidate, signature);
      return signature;
    };
    const known = new Map<string, Map<T, InstantiatedCall | null>>();
    const instantiated = (c: T, isExpanded: boolean, isForChoice = false): InstantiatedCall | null => {
      const kind = `${isExpanded} ${isForChoice}`;
      const calls = known.get(kind) ?? new Map<T, InstantiatedCall | null>();
      known.set(kind, calls);
      const call = calls.get(c);
      if (call !== undefined) return call;
      const found = instantiateFor(signatureFor(c), null, isExpanded, isForChoice);
      calls.set(c, found);
      return found;
    };
    if (argTypes.some(isErrorType)) {
      const symbol = candidates.find((c) => c.params.length === argTypes.length) ?? candidates[0];
      if (symbol === undefined) return null;
      const { typeParams, returnType } = signatureFor(symbol);
      const isKnown = !mentionsTypeParam(returnType, new Set(typeParams.map((tp) => tp.key)));
      return { symbol, returnType: isKnown ? returnType : TYPE_ERROR };
    }

    /**
     * `listOf(number(), "a")` with `<T extends Number> T number()`: a call that cannot give what the
     * other values ask for counts with its bound.
     */
    const instantiateFor = (signature: CallSignature, target: JavaType | null, isExpanded: boolean, isForChoice = false): InstantiatedCall | null => {
      const call = this.instantiate(signature, argTypes, target, isExpanded, typeArgs, isForChoice);
      if (call === null || typeArgs !== undefined || (target?.kind === "primitive" && call.outside !== null)) return call;
      const settle = (t: JavaType): JavaType => {
        const choices = choicesOf(t)?.map(settle);
        if (choices !== undefined) return { ...t, choices } as JavaType;
        return t.kind === "class" && t.openness === "unknown" && t.typeArgs === undefined ? settledType(t) : t;
      };
      const isBounded = (t: JavaType): boolean =>
        choicesOf(t)?.some(isBounded) ??
        (t.kind === "class" && t.openness === "unknown" && t.typeArgs === undefined && t.name !== "Object");
      const settled = argTypes.map((t, i) =>
        argNodes[i] !== undefined && isBounded(t) && !this.canGive(argNodes[i], t, call.params[i]!, isAssignable) ? settle(t) : t,
      );
      return settled.every((t, i) => t === argTypes[i]) ? call : this.instantiate(signature, settled, target, isExpanded, typeArgs, isForChoice);
    };
    const isApplicable = (c: T, isExpanded: boolean, fits: typeof isAssignable): boolean => {
      if (!isExpanded && c.params.length !== argTypes.length) return false;
      const call = instantiated(c, isExpanded, true);
      const deciding = this.decidingTypes(signatureFor(c), argTypes, isExpanded, typeArgs);
      // What a lambda expression inside of another call gives does not matter yet either (JLS §15.12.2.2).
      const isOpenCall = (type: JavaType): boolean => type.kind === "class" && type.call?.typeFor !== undefined;
      const guesses = call?.guesses.map((guess, i) => guess ?? (isOpenCall(deciding[i]!) ? call.params[i]! : null));
      if (call === null || call.outside !== null) return false;
      // An `ArrayList<? super Dog>` and an `ArrayList<Dog>` have an `ArrayList<?>` in common, which is no `ArrayList<? super Dog>`.
      const isShared = (type: JavaType, param: JavaType): boolean => {
        const result = resultOf(type);
        if (!takesLess(param) || result === null) return true;
        // To an `ArrayList<? super T>`, the `?` of a value in a lambda expression is no type that `T` could be below.
        if (result.values.some((value) => hasQuestion(value) || (value.kind === "class" && value.keepsQuestion === true))) return false;
        return isTrial || signatureFor(c).typeParams.length > 0 || fits(param, withoutResult(type), this.hierarchy);
      };
      return this.canGiveAll(argNodes, deciding, call.params, fits, guesses) && deciding.every((type, i) => isShared(type, call.params[i]!));
    };
    // What the workshop does not know well enough: for an `ArrayList<? super T>`, where each value in
    // `pick(listOf(dog), animals)` comes from, or which lists an array has whose call still looks for its
    // types; and what a type can be that only has to be a `Comparable` of itself.
    const isUnsureFor = (type: JavaType, param: JavaType, typeParams: readonly BoundedParam[]): boolean => {
      if (type.kind === "array" && type.openness !== undefined) return typeParams.length > 0 && param.kind === "array" && hasQuestion(type.element);
      if (type.kind !== "class" || param.kind !== "class") return false;
      const onlyKnown = onlyKnownOf(type);
      if (onlyKnown !== undefined) return isUnsureBetween(onlyKnown, param, typeParams);
      return typeParams.length > 0 && type.call?.hasSeveral === true && hasQuestion(type) && takesLess(param);
    };
    const isUnsure = (c: T): boolean =>
      c.params.length === argTypes.length && c.params.some((_, i) => isUnsureFor(argTypes[i]!, signatureFor(c).params[i]!, signatureFor(c).typeParams));
    // `Comparator.comparing(byName)` can only mean the one method that takes a single value.
    const possible = candidates.filter((c) => (c.isVarargs ? argTypes.length >= c.params.length - 1 : argTypes.length === c.params.length));
    if (possible.length > 1 && possible.some(isUnsure)) {
      if (!isTrial) this.diagnostics.push(diagOverloadUnsure(this.currentUri, span, this.currentLineIndex, displayName, argTypes.map(describeType).join(", "), nodeId));
      return null;
    }
    let isExpanded = false;
    let applicable = candidates.filter((c) => isApplicable(c, false, isAssignableStrict));
    if (applicable.length === 0) applicable = candidates.filter((c) => isApplicable(c, false, isAssignable));
    if (applicable.length === 0) {
      isExpanded = true;
      applicable = candidates.filter((c) => c.isVarargs === true && isApplicable(c, true, isAssignable));
    }

    /** `<A extends T> f(A a)` of a `Box<String>` takes a `String`, which `A` alone does not say. */
    const withBoundInObject = (type: JavaType, { typeParams }: CallSignature): JavaType => {
      const tp = type.kind === "class" ? typeParams.find(({ key }) => key === type.typeParam) : undefined;
      return tp === undefined || tp.bound.kind === "wildcard" || sameType(tp.bound, this.hierarchy.boundOf(tp.key)) ? type : tp.bound;
    };
    /** `a` can take the place of `b` in every call that fits `a` (JLS §15.12.2.5). */
    const isMoreSpecific = (a: T, b: T): boolean => {
      const [sigA, sigB] = [signatureFor(a), signatureFor(b)];
      const count = isExpanded ? Math.max(argTypes.length, sigA.params.length, sigB.params.length) : argTypes.length;
      const params = (isExpanded ? expandVarargs(sigA.params, count)! : sigA.params).map((type) => withBoundInObject(type, sigA));
      const other = this.instantiate(sigB, params, null, isExpanded);
      return (
        other !== null &&
        other.outside === null &&
        params.every((param, i) => this.isMoreSpecificFor(argTypes[i], param, other.params[i]!))
      );
    };
    const best = applicable.filter((c) => applicable.every((o) => o === c || isMoreSpecific(c, o)));
    // `<A> void f(A a)` of a superclass next to a `default void f(Object o)`: objects run the one of the class.
    const erasureOf = (c: T): string =>
      signatureFor(c).params.map((type) => typeToString(erasedType(withBoundInObject(type, signatureFor(c))))).join();
    const chosen = best.length > 1 && new Set(best.map(erasureOf)).size === 1 ? best.filter((c) => !this.isFromInterface(c)) : best;
    const symbol = applicable.length === 1 ? applicable[0]! : chosen.length === 1 ? chosen[0]! : null;
    if (symbol === null) {
      if (isTrial) return null;
      if (applicable.length === 0 && this.explainFunctions(candidates, signatureFor, argNodes, argTypes, typeArgs)) return null;
      const args = argTypes.map(describeType).join(", ");
      const [only] = candidates;
      const expected =
        candidates.length === 1 && only !== undefined
          ? `(${signatureFor(only).params.map(describePlace).join(", ")})`
          : `passende Argumente für ${displayName}`;
      const outside = candidates.length === 1 && only !== undefined ? instantiated(only, false)?.outside : null;
      const unknown =
        candidates.length === 1 && only !== undefined && only.params.length === argTypes.length ? unknownIn(signatureFor(only).params) : null;
      const typeCount = candidates.length === 1 && only !== undefined ? signatureFor(only).typeParams.length : 0;
      if (typeArgs !== undefined && typeCount > 0 && typeArgs.length !== typeCount) {
        this.diagnostics.push(
          diagTypeArgumentCount(this.currentUri, span, this.currentLineIndex, displayName, typeCount, typeArgs.length, nodeId),
        );
        return null;
      }
      this.diagnostics.push(
        applicable.length > 0
          ? diagOverloadAmbiguous(this.currentUri, span, this.currentLineIndex, displayName, args, nodeId)
          : outside != null
          ? diagOutsideOfBound(
              this.currentUri, span, this.currentLineIndex, displayName, outside.name, describeType(outside.bound), args, nodeId,
            )
          : diagTypeMismatch(this.currentUri, span, this.currentLineIndex, expected, `(${args})`, nodeId, unknown),
      );
      return null;
    }

    const signature = signatureFor(symbol);
    const call = instantiated(symbol, isExpanded)!;
    const forTarget = (target: JavaType, isForChoice = false): InstantiatedCall | null => {
      const fitting = instantiateFor(signature, target, isExpanded, isForChoice);
      return fitting !== null &&
        fitting.outside === null &&
        isAssignable(target, this.capturedResult(withResult(fitting), callKey), this.hierarchy) &&
        argTypes.every((type, i) => this.takesWritten(type, fitting.params[i]!)) &&
        this.canGiveAll(argNodes, this.decidingTypes(signature, argTypes, isExpanded, typeArgs), fitting.params, isAssignable, fitting.guesses)
        ? fitting
        : null;
    };
    const fitting = new Map<string, boolean>();
    const fits = (target: JavaType): boolean => {
      const key = typeKey(target);
      const isFitting = fitting.get(key) ?? forTarget(target, true) !== null;
      fitting.set(key, isFitting);
      return isFitting;
    };
    const isWaiting = argNodes.some(
      (node, i) => node !== undefined && (this.isUnsettled(node) || (call.guesses[i] != null && this.openCalls.has(makeNodeKey(this.currentUri, node.id)))),
    );
    const packed = { from: signature.params.length - 1, arrayType: TYPE_ERROR };
    const complete = (target: JavaType | null): InstantiatedCall => {
      const chosen = (target === null ? null : forTarget(target)) ?? call;
      const reported = this.diagnostics.length;
      this.fitArguments(argNodes, argTypes, chosen.params);
      if (chosen.throws.length > 0) this.throwsOfCalls.set(callKey, chosen.throws);
      if (isWaiting && chosen.outside !== null && this.diagnostics.length === reported) {
        const args = argTypes.map(describeType).join(", ");
        const { name, bound } = chosen.outside;
        this.diagnostics.push(
          diagOutsideOfBound(this.currentUri, span, this.currentLineIndex, displayName, name, describeType(bound), args, nodeId),
        );
      }
      packed.arrayType = erasedType(chosen.last);
      return chosen;
    };
    const isForPlace = typeArgs === undefined && mentionsTypeParam(signature.returnType, new Set(signature.typeParams.map((tp) => tp.key)));
    // A lambda expression can only be checked once, when all types are known.
    const { returnType, openness, call: open, result } =
      isTrial || (isForPlace && isWaiting) ? call : complete(null);
    const packing = isExpanded ? { packed } : {};
    if (isForPlace && (isWaiting || openness !== null)) {
      const completeFor = (target: JavaType): JavaType => {
        // From now on, also what its lambda expressions and method references give counts.
        this.openCalls.set(callKey, { complete: completeFor, fits: (t) => forTarget(t) !== null });
        return complete(target).returnType;
      };
      this.openCalls.set(callKey, { complete: completeFor, fits });
      if (isWaiting) {
        this.unsettled.set(callKey, (target) => {
          if (target !== null) return completeFor(target);
          const chosen = complete(null);
          return chosen.call?.alone ?? chosen.returnType;
        });
      }
    }
    const otherViews = isForPlace ? [...call.limits, ...sharedViews(returnType, openness, (t) => forTarget(t, true) !== null)] : [];
    const views = { ...(otherViews.length > 0 ? { otherViews } : {}), ...(isForPlace && call.isVague ? { isVague: true } : {}) };
    if (isForPlace && returnType.kind === "array" && openness !== null) {
      return { symbol, returnType: { ...returnType, openness: "unknown", call: { fits } }, packing };
    }
    if (!isForPlace || returnType.kind === "array") return { symbol, returnType: isForPlace ? ({ ...withResult({ returnType, result }), ...views } as JavaType) : returnType, packing };
    if (returnType.kind !== "class") return { symbol, returnType, packing };
    const typeFor = (target: JavaType): JavaType | null => {
      const fitting = forTarget(target);
      return fitting === null || fitting.openness === "unknown" ? null : fitting.returnType;
    };
    const isSettled = openness === null || (openness === "adjustable" && returnType.typeArgs === undefined);
    if (isSettled) return { symbol, returnType: { ...withResult({ returnType, result }), ...views } as JavaType, packing };
    const gives = (target: JavaType): boolean => {
      const params = forTarget(target)?.params;
      return params !== undefined && argTypes.every((type, i) => this.gives(type, params[i]!));
    };
    const resultParam = signature.typeParams.find(({ key }) => key === (signature.returnType as ClassType).typeParam);
    const onlyKnown = openness === "unknown" ? resultParam : undefined;
    const openCall = open ?? { declared: signature.returnType as ClassType, alone: null, onlyKnown, openness: new Map(), vague: new Set() };
    // `same(x -> 1)`: the place alone says which type that is, so the call cannot say more about it.
    const waiting = { ...(isWaiting ? { gives } : {}), ...(isWaiting && open !== null ? { typeFor } : {}) };
    return { symbol, returnType: { ...returnType, openness, call: { ...waiting, ...openCall, fits }, ...views }, packing };
  }

  /**
   * If only one method can be meant and only a lambda expression or method reference does not fit,
   * the messages can say what is wrong inside of it.
   */
  private explainFunctions<T extends MethodSymbol | ConstructorSymbol>(
    candidates: readonly T[],
    signatureFor: (candidate: T) => CallSignature,
    argNodes: readonly (SyntaxNode | undefined)[],
    argTypes: readonly JavaType[],
    typeArgs?: readonly JavaType[],
  ): boolean {
    if (!argTypes.some(isOpenFunction)) return false;
    const [only, ...others] = candidates.filter((c) => c.params.length === argTypes.length);
    if (only === undefined || others.length > 0) return false;
    const call = this.instantiate(signatureFor(only), argTypes, null, false, typeArgs);
    const otherTypes = argTypes.map((type) => (isOpenFunction(type) ? TYPE_NULL : type));
    if (call === null || call.outside !== null || !this.canGiveAll(argNodes, otherTypes, call.params, isAssignable, call.guesses)) return false;
    const reported = this.diagnostics.length;
    this.fitArguments(argNodes, argTypes, call.params);
    return this.diagnostics.length > reported;
  }

  /** The branches of `c ? a : b` or a `switch` whose `type` still depends on the place it goes to. */
  private branchesAt(node: SyntaxNode, type: JavaType): readonly SwitchResult[] | undefined {
    return choicesOf(type) === undefined ? undefined : this.branchesOf.get(makeNodeKey(this.currentUri, node.id));
  }

  /** The call at `node`, if it still looks for its types. */
  private openCallAt(node: SyntaxNode): { complete(target: JavaType): JavaType; fits(target: JavaType): boolean } | undefined {
    const isCall = node.kind === SyntaxKind.CallExpr || node.kind === SyntaxKind.NewExpr;
    return isCall ? this.openCalls.get(makeNodeKey(this.currentUri, node.id)) : undefined;
  }

  /**
   * Whether the value of `node` can go to a place of type `target`. Calls that still look for their
   * types are asked for it, without settling on them yet.
   */
  private canGive(node: SyntaxNode, type: JavaType, target: JavaType, fits: typeof isAssignable): boolean {
    if (node.kind === SyntaxKind.ParenthesizedExpr) return this.canGive(node.children()[0]!, type, target, fits);
    const branches = this.branchesAt(node, type);
    if (branches !== undefined) return branches.every((b) => this.canGive(b.node, b.type, target, fits));
    const call = this.openCallAt(node);
    const given = this.capturedValue(node, type);
    // `show(last(circle, square))`: next to their common class, the result is also all interfaces both have.
    const isPossible = fits(target, given, this.hierarchy) || (call !== undefined && target.kind === "class");
    return isPossible && (call === undefined || call.fits(target));
  }

  /**
   * `canGive` for all arguments of a call. `argNodes` is empty where the values have no code of
   * their own. `guesses`: see `InstantiatedCall`; those arguments are not asked for the exact type yet.
   */
  private canGiveAll(
    argNodes: readonly (SyntaxNode | undefined)[],
    argTypes: readonly JavaType[],
    params: readonly JavaType[],
    fits: typeof isAssignable,
    guesses: readonly (JavaType | null)[] = [],
  ): boolean {
    return (
      params.length === argTypes.length &&
      params.every((param, i) => {
        const [node, type, guess] = [argNodes[i], argTypes[i]!, guesses[i] ?? null];
        if (guess === null) return node === undefined ? fits(param, type, this.hierarchy) : this.canGive(node, type, param, fits);
        // A lambda expression finds the types in the place itself.
        return (choicesOf(type) ?? [type]).every((t) => fits(t.kind === "function" ? param : guess, t, this.hierarchy));
      })
    );
  }

  /** Lets arguments like `new Name<>()` find their types and reports those that do not fit after all. */
  private fitArguments(
    argNodes: readonly (SyntaxNode | undefined)[],
    argTypes: readonly JavaType[],
    params: readonly JavaType[],
  ): void {
    params.forEach((param, i) => {
      const [node, type] = [argNodes[i], argTypes[i]];
      if (node === undefined || type === undefined) return;
      this.argumentPlaces.set(makeNodeKey(this.currentUri, node.id), erasedType(param));
      const found = this.fitToTarget(node, type, param);
      const fitted = settledType(found);
      const given = withResult({ returnType: fitted, result: resultOf(found) });
      const isReported = this.diagnostics.some((d) => d.nodeId === node.id && d.uri === this.currentUri);
      if (!this.canGive(node, given, param, isAssignable) && !isReported) this.reportMismatch(node, param, fitted);
    });
  }

  // -------------------------------------------------------------------------
  // Lambda Expressions & Method References
  // -------------------------------------------------------------------------

  private reportFunction(node: SyntaxNode, problem: FunctionProblem, isLambda: boolean): JavaType {
    this.diagnostics.push(diagFunctionProblem(this.currentUri, node.span, this.currentLineIndex, problem, isLambda, node.id));
    return TYPE_ERROR;
  }

  /** The method a lambda expression or method reference stands for in a place of type `target`; reports it if there is none. */
  private functionFor(
    node: SyntaxNode,
    target: JavaType | null,
    paramTypes: readonly JavaType[] | null,
    isLambda: boolean,
  ): FunctionSignature | null {
    if (target !== null && isErrorType(target)) return null;
    const signature = target === null ? null : this.functional.signatureOf(target, paramTypes);
    if (signature !== null && isLambda && (signature.method.typeParams?.length ?? 0) > 0) {
      const problem = { kind: "genericMethod", type: describeType(target!), method: displaySignature(signature.method) } as const;
      this.reportFunction(node, problem, isLambda);
      return null;
    }
    if (signature !== null) return signature;
    if (target === null) {
      this.reportFunction(node, { kind: "noPlace" }, isLambda);
    } else if (this.functional.isInterface(target) && this.functional.openMethods(target.name).length === 1) {
      this.reportFunction(node, { kind: "openTypeArgument", type: describeType(target) }, isLambda);
    } else if (this.functional.isInterface(target)) {
      const methods = this.functional.openMethods(target.name).map((m) => displaySignature(m));
      this.reportFunction(node, { kind: "methodCount", type: target.name, methods }, isLambda);
    } else {
      this.reportFunction(node, { kind: "noInterface", type: describePlace(target) }, isLambda);
    }
    return null;
  }

  /** Name and parameters of the method as they are for this interface type, e.g. `test(String)`. */
  private displayFunction({ method, params }: FunctionSignature): string {
    return displaySignature(method, params.map((p) => withoutCaptures(p)));
  }

  private checkLambda(node: SyntaxNode, scope: LexicalScope): JavaType {
    const body = lambdaBody(node);
    if (body === null) return TYPE_ERROR;
    this.hasOwnFunctions ||= !this.currentUri.startsWith("stdlib:");
    const params = lambdaParameters(node);
    const isTyped = params.every((p) => p.typeNode !== null);
    if (new Set(params.map((p) => (p.isVar ? "var" : p.typeNode !== null))).size > 1) {
      this.reportFunction(node, { kind: "mixedParameters" }, true);
    }
    const varArray = params.find((p) => p.isVar && dimensionsOf(p.node) > 0);
    if (varArray !== undefined) this.reportFunction(varArray.node, { kind: "varArray" }, true);
    const misplaced = params.slice(0, -1).find((p) => findDirectToken(p.node, TokenKind.Ellipsis) !== null);
    if (misplaced !== undefined) {
      this.diagnostics.push(diagMisplacedVarargs(this.currentUri, misplaced.node.span, this.currentLineIndex, misplaced.node.id));
    }
    const written = isTyped
      ? params.map((p) => {
          let type = this.resolveTypeNode(p.typeNode!, this.currentUri, this.currentLineIndex);
          for (let i = 0; i < dimensionsOf(p.node); i++) type = makeArrayType(type);
          return type;
        })
      : null;

    const returns = returnStatements(body);
    const isBlock = body.kind === SyntaxKind.Block;
    const canGiveNothing = isBlock ? returns.every((r) => r.children().length === 0) : isStatementExpression(body) || body.hasError;
    const neverEnds = isBlock && this.neverEnds(node, body, scope);
    const canGiveValue = !isBlock || (returns.every((r) => r.children().length > 0) && neverEnds);

    const known = new Map<string, Attempt<readonly SwitchResult[]>>();
    const resultsFor = (types: readonly JavaType[]): Attempt<readonly SwitchResult[]> => {
      const key = types.map(typeKey).join();
      const results = known.get(key) ?? this.speculate(() => this.checkFunctionBody(node, scope, types, null));
      known.set(key, results);
      return results;
    };
    const type: FunctionType = {
      kind: "function",
      isLambda: true,
      paramTypes: written,
      suits: (target) => {
        const signature = this.functional.signatureOf(target, written);
        if (signature === null || signature.params.length !== params.length) return false;
        if ((signature.method.typeParams?.length ?? 0) > 0) return false;
        const { returnType } = signature;
        if (!(isVoidType(returnType) ? canGiveNothing : canGiveValue)) return false;
        // Without types, Java looks at nothing else when it chooses between methods (JLS §15.12.2.2).
        if (written === null) return true;
        if (!written.every((t, i) => isErrorType(t) || sameType(t, signature.params[i]!))) return false;
        if (isVoidType(returnType)) return true;
        const { result, again } = resultsFor(written);
        return again(() =>
          result.every((r) => this.canGive(r.node, r.type, returnType, isAssignable) || this.isFittingConstant(r.node, returnType)),
        );
      },
      resultsFor: (types) => {
        const { result, again } = resultsFor(written ?? types);
        return again(() => result.map((r) => this.capturedOutside(r.node, r.type, written !== null)));
      },
    };
    this.unsettled.set(makeNodeKey(this.currentUri, node.id), (target) => {
      let signature = this.functionFor(node, target, written, true);
      if (signature !== null && !isAssignableStrict(target!, signature.type, this.hierarchy)) {
        signature = this.functional.signatureOf(target!);
      }
      if (signature !== null && signature.params.length !== params.length) {
        const [expected, actual] = [signature.params.length, params.length];
        this.reportFunction(node, { kind: "parameterCount", method: this.displayFunction(signature), expected, actual }, true);
        signature = null;
      }
      const wrong = signature === null ? -1 : (written ?? []).findIndex((t, i) => !isErrorType(t) && !sameType(t, signature!.params[i]!));
      if (wrong >= 0) {
        const expected = signature!.params[wrong]!;
        // For a `Consumer<? super Object>` it is the `Object` that matters.
        const isOpen = captureOf(expected)?.lower != null;
        this.reportMismatch(params[wrong]!.node, isOpen ? withoutCaptures(expected) : expected, written![wrong]!);
        signature = null;
      }
      const types: readonly JavaType[] = signature?.params ?? written ?? params.map(() => TYPE_ERROR);
      if (signature === null) {
        // Its variables still get their types, so that the editor can help inside of it.
        this.checkFunctionBody(node, scope, types, TYPE_ERROR);
        return TYPE_ERROR;
      }
      const { returnType } = signature;
      const names = { method: this.displayFunction(signature), returnType: describePlace(returnType) };
      if (isVoidType(returnType) && !isBlock && !canGiveNothing) this.reportFunction(body, { kind: "resultUnused", ...names }, true);
      if (isBlock && !isVoidType(returnType) && !isErrorType(returnType) && !neverEnds) {
        this.reportFunction(node, { kind: "resultMissing", ...names }, true);
      }
      const symbols = this.checkFunctionBody(node, scope, types, returnType);
      this.setResolvedSymbol(node.id, {
        kind: "function",
        symbol: {
          interfaceType: signature.type,
          method: signature.method,
          methodParams: signature.params,
          returnType,
          throws: signature.throws,
          params: symbols,
          body,
          uri: this.currentUri,
          isLambda: true,
        },
      });
      return signature.type;
    });
    return type;
  }

  /** `alwaysReturns` for the block of a lambda expression. Whether `while (RUNNING)` ends is only known once its code is checked. */
  private neverEnds(node: SyntaxNode, body: SyntaxNode, scope: LexicalScope): boolean {
    if (this.alwaysReturns(body)) return true;
    const isLoop = ({ kind }: SyntaxNode): boolean =>
      kind === SyntaxKind.WhileStmt || kind === SyntaxKind.DoWhileStmt || kind === SyntaxKind.ForStmt;
    const hasLoop = (part: SyntaxNode): boolean => isLoop(part) || part.children().some(hasLoop);
    if (!hasLoop(body)) return false;
    return this.speculate(() => {
      this.checkFunctionBody(node, scope, lambdaParameters(node).map(() => TYPE_ERROR), null);
      return this.alwaysReturns(body);
    }).result;
  }

  /**
   * Checks the code behind `->` for parameters of these types. With `returnType`, every result has
   * to fit; then it returns the variables of the parameters. Otherwise it returns the results.
   */
  private checkFunctionBody(node: SyntaxNode, scope: LexicalScope, types: readonly JavaType[], returnType: null): SwitchResult[];
  private checkFunctionBody(node: SyntaxNode, scope: LexicalScope, types: readonly JavaType[], returnType: JavaType): LocalVarSymbol[];
  private checkFunctionBody(
    node: SyntaxNode,
    scope: LexicalScope,
    types: readonly JavaType[],
    returnType: JavaType | null,
  ): SwitchResult[] | LocalVarSymbol[] {
    const inner = new LexicalScope(scope);
    const symbols = lambdaParameters(node).map((p, i): LocalVarSymbol => {
      const name = p.nameToken.text;
      const symbol = {
        name,
        type: types[i] ?? TYPE_ERROR,
        isFinal: hasModifier(p.node, TokenKind.FinalKeyword),
        declNodeId: p.node.id,
        span: p.nameToken.span,
      };
      if (inner.hasInChain(name)) {
        this.diagnostics.push(
          diagDuplicateDeclaration(this.currentUri, p.nameToken.span, this.currentLineIndex, "Variable", name, p.node.id),
        );
      }
      inner.vars.set(name, symbol);
      if (p.node !== node) {
        this.setNodeType(p.node.id, symbol.type);
        this.setResolvedSymbol(p.node.id, { kind: "local", symbol });
      }
      return symbol;
    });

    const { currentReturnType, assignableFinals, jumpTargets, switchResults, collectedReturns, bodyWithoutReturn } = this;
    const { inInitializer, inConstructorCall, isBehindThisCall, isCreatingObject } = this;
    const results: SwitchResult[] = [];
    this.enterBody(this.currentIsStatic, returnType ?? TYPE_ERROR);
    // Which fields and methods the code can use depends on the place of the lambda expression.
    Object.assign(this, { inInitializer, inConstructorCall, isBehindThisCall, isCreatingObject });
    this.switchResults = [];
    this.collectedReturns = returnType === null ? results : null;
    this.lambdaDepth += 1;
    try {
      const body = lambdaBody(node)!;
      if (body.kind === SyntaxKind.Block) {
        this.checkBlock(body, inner);
      } else if (returnType === null) {
        results.push({ node: body, type: this.checkOpen(body, inner) });
      } else if (isVoidType(returnType)) {
        this.checkExpression(body, inner);
      } else {
        this.requireAssignable(body, returnType, this.checkExpressionFor(body, returnType, inner));
      }
    } finally {
      Object.assign(this, { currentReturnType, assignableFinals, jumpTargets, switchResults, collectedReturns, bodyWithoutReturn });
      this.lambdaDepth -= 1;
    }
    return returnType === null ? results : symbols;
  }

  /**
   * `(String s) -> 1` is no `Function<? super Integer, R>`. Only calls that look for their types see
   * that while Java chooses between methods; elsewhere the number of parameters is enough.
   */
  private takesWritten(type: JavaType, target: JavaType): boolean {
    const choices = choicesOf(type);
    if (choices !== undefined) return choices.every((choice) => this.takesWritten(choice, target));
    if (type.kind !== "function" || !type.isLambda || type.paramTypes === null) return true;
    const signature = this.functional.signatureOf(target, type.paramTypes);
    return signature === null || isAssignableStrict(target, signature.type, this.hierarchy);
  }

  /** Whether `type` fits a `target` with everything that lambda expressions and method references in it give. */
  private gives(type: JavaType, target: JavaType): boolean {
    const choices = choicesOf(type);
    if (choices !== undefined) return choices.every((choice) => this.gives(choice, target));
    if (type.kind !== "function") {
      const call = type.kind === "class" ? type.call : undefined;
      return isAssignable(target, type, this.hierarchy) && call?.gives?.(target) !== false;
    }
    const signature = type.suits(target) ? this.functional.signatureOf(target, type.isLambda ? type.paramTypes : null) : null;
    if (signature === null || !this.takesWritten(type, target)) return false;
    if (isVoidType(signature.returnType)) return true;
    const results = type.resultsFor(signature.params);
    return (type.isLambda || results.length > 0) && results.every((result) => this.gives(result, signature.returnType));
  }

  /** Whether a place of type `param` says more about the argument than one of type `other` (JLS §15.12.2.5). */
  private isMoreSpecificFor(arg: JavaType | undefined, param: JavaType, other: JavaType): boolean {
    if (isAssignableStrict(other, param, this.hierarchy)) return true;
    if (arg === undefined) return false;
    const choices = choicesOf(arg);
    if (choices !== undefined) return choices.every((choice) => this.isMoreSpecificFor(choice, param, other));
    if (arg.kind !== "function" || arg.paramTypes === null) return false;
    const [own, wanted] = [this.functional.signatureOf(this.captured(param)), this.functional.signatureOf(other)];
    if (own === null || wanted === null || this.isSubtype(wanted.type.name, own.type.name)) return false;
    if (own.params.length !== wanted.params.length || !own.params.every((p, i) => takesExactly(p, wanted.params[i]!))) return false;
    if (isVoidType(wanted.returnType)) return true;
    if (isVoidType(own.returnType)) return false;
    if (isAssignableStrict(wanted.returnType, own.returnType, this.hierarchy)) return true;
    const results = arg.resultsFor(wanted.params);
    const isValue = own.returnType.kind === "primitive";
    if (isValue !== (wanted.returnType.kind === "primitive")) {
      return results.every((r) => (settledType(r).kind === "primitive") === isValue);
    }
    return results.every((r) => r.kind === "function" && this.isMoreSpecificFor(r, own.returnType, wanted.returnType));
  }

  /** Runs `check` for code that is not in the current file. */
  private inGeneratedCode<T>({ uri, lineIndex }: GeneratedCode, check: () => T): T {
    const { currentUri, currentLineIndex } = this;
    this.currentUri = uri;
    this.currentLineIndex = lineIndex;
    try {
      return check();
    } finally {
      this.currentUri = currentUri;
      this.currentLineIndex = currentLineIndex;
    }
  }

  /** What stands in front of `::`; `null` if that is reported already. */
  private checkReferenceQualifier(qualifier: SyntaxNode, scope: LexicalScope, isCreation: boolean): ReferenceQualifier | null {
    const source = qualifier.text().trim();
    const isTypeNode = isTypeNodeKind(qualifier.kind);
    const [first] = (isTypeNode ? null : dottedName(qualifier))?.split(".") ?? [];
    // In front of `::new` stands a class, even if a variable has the same name (JLS §15.13).
    const isVariable =
      !isCreation &&
      first !== undefined &&
      (scope.lookup(first) !== null || (this.currentClass !== null && this.findFields(this.currentClass.name, first).length > 0));
    if (isTypeNode || (first !== undefined && !isVariable)) {
      const code = parseGeneratedType(`${this.currentUri}$type${qualifier.id}`, source);
      const name = code === null ? "" : this.extractTypeReferenceName(code.node);
      const isKnown =
        isTypeNode || this.activeTypeParams.has(name) || this.classes.has(name) || BUILTIN_CLASS_NAMES.has(name) || isJavaApiClass(name);
      if (code !== null && isKnown) {
        const reported = this.diagnostics.length;
        const counted = this.typeArgumentCounts.length;
        const type = this.inGeneratedCode(code, () => this.resolveTypeNode(code.node, this.currentUri, code.lineIndex));
        const problems = this.diagnostics.splice(reported);
        this.diagnostics.push(...problems.map((d) => this.movedTo(qualifier, d)));
        const place = { uri: this.currentUri, lineIndex: this.currentLineIndex, node: qualifier };
        this.typeArgumentCounts.push(...this.typeArgumentCounts.splice(counted).map((entry) => ({ ...entry, ...place })));
        for (const [key, entry] of [...this.usedTypeArguments]) {
          if (entry.uri === code.uri) this.usedTypeArguments.set(`${place.uri}:${key}`, { ...entry, ...place });
        }
        if (isErrorType(type)) return null;
        if (type.kind === "class") {
          const className = name as BuiltinClassName;
          this.setResolvedSymbol(qualifier.id, this.classes.has(name) ? { kind: "class_ref", className } : { kind: "builtin_class", className });
        }
        const isRaw =
          type.kind === "class" && type.typeArgs === undefined && type.typeParam === undefined &&
          (this.classes.get(type.name)?.typeParams.length ?? 0) > 0;
        return { className: name, type, isRaw, source, needsValue: false };
      }
    }
    const type = settledType(this.withoutTypeParam(this.checkExpression(qualifier, scope)));
    if (isErrorType(type)) return null;
    const symbol = this.resolvedSymbols.get(makeNodeKey(this.currentUri, qualifier.id));
    const isSelf =
      qualifier.kind === SyntaxKind.ThisExpr || qualifier.kind === SyntaxKind.SuperExpr || qualifiedSelfKeyword(qualifier) !== null;
    if (symbol?.kind !== "system_out" && type.kind !== "class" && type.kind !== "array") {
      this.reportMismatch(qualifier, TYPE_OBJECT, type);
      return null;
    }
    const needsValue = !isSelf && symbol?.kind !== "system_out";
    return { className: null, type, isRaw: false, source: needsValue ? "$object" : source, needsValue };
  }

  /** The message `problem` about generated code, at the place in the program it comes from. */
  private movedTo(node: SyntaxNode, problem: Diagnostic): Diagnostic {
    return createSemanticDiagnostic({ ...problem, uri: this.currentUri, span: node.span, lineIndex: this.currentLineIndex, nodeId: node.id });
  }

  /** All methods or constructors `name` in front of `::name` may mean. */
  private referencedMethods({ type, className }: ReferenceQualifier, name: string): readonly ReferencedMethod[] {
    const describe = (m: MethodSymbol | ConstructorSymbol, params: readonly JavaType[]): ReferencedMethod => ({
      params,
      isStatic: "isStatic" in m && m.isStatic,
      isVarargs: m.isVarargs === true,
      isGeneric: "typeParams" in m && (m.typeParams?.length ?? 0) > 0,
    });
    if (name === "new") {
      if (type.kind === "array") return [{ params: [TYPE_INT], isStatic: true, isVarargs: false, isGeneric: false }];
      const constructors = type.kind === "class" ? (this.classes.get(type.name)?.constructors ?? []) : [];
      return constructors
        .filter((c) => c.isPrivate !== true || this.canAccessPrivate(c.className))
        .map((c) => ({ ...describe(c, c.params.map((p) => this.typeInObject(type, c, p.type))), isStatic: true }));
    }
    const seen = this.withoutTypeParam(type);
    const receiver = this.captured(seen);
    const own = this.collectMethods(seen, name).map((m) => describe(m, this.paramTypes(receiver, m).map((p) => withoutCaptures(p))));
    const typeName = typeToString(seen);
    const fromTable = (table: Readonly<Record<string, readonly BuiltinMethodSpec[]>> | undefined, isStatic: boolean): ReferencedMethod[] =>
      (findBuiltinSpecs(table ?? {}, name) ?? []).map(({ params }) => ({ params, isStatic, isVarargs: false, isGeneric: false }));
    const isBuiltin = seen.kind !== "class" || !this.classes.has(seen.name);
    const methods = [
      ...own,
      ...(isBuiltin && isStringType(seen) ? fromTable(STRING_METHODS, false) : []),
      ...(isBuiltin ? fromTable(WRAPPER_OBJECT_METHODS[typeName], false) : []),
      ...(isBuiltin && className !== null ? fromTable(STATIC_METHOD_TABLES[typeName], true) : []),
      ...(isBuiltin && isValueMethod(`${typeName}.${name}`)
        ? [{ params: [TYPE_OBJECT], isStatic: true, isVarargs: false, isGeneric: false }]
        : []),
    ];
    // A `static String toString(int n)` does not replace the `toString()` every object has.
    const inherited = fromTable(OBJECT_METHODS, false).filter(
      ({ params }) => !methods.some((m) => !m.isStatic && m.params.length === params.length && m.params.every((p, i) => typesEqual(p, params[i]!))),
    );
    return [...methods, ...inherited];
  }

  private checkMethodRef(node: SyntaxNode, scope: LexicalScope): JavaType {
    const [qualifierNode] = node.children();
    const nameTok = node.tokens().findLast((t) => t.kind === TokenKind.Identifier || t.kind === TokenKind.NewKeyword);
    if (qualifierNode === undefined || nameTok === undefined) return TYPE_ERROR;
    const name = nameTok.text;
    const qualifier = this.checkReferenceQualifier(qualifierNode, scope, name === "new");
    if (qualifier === null) return TYPE_ERROR;
    if (name === "new" && !this.isCreatable(node, qualifierNode, qualifier)) return TYPE_ERROR;
    const typeArgsNode = findDirectChild(node, SyntaxKind.TypeArgumentList);
    const typeArgs = typeArgsNode?.text().trim() ?? "";
    if (typeArgsNode !== null) {
      const known = this.usedTypeArguments.size;
      const types = typeArgsNode.children().map((child) => this.resolveTypeArgument(child, this.currentUri, this.currentLineIndex));
      if (types.some(isErrorType)) return TYPE_ERROR;
      // Java does not ask here whether they keep to the bounds of their classes.
      for (const key of [...this.usedTypeArguments.keys()].slice(known)) this.usedTypeArguments.delete(key);
      // Behind `Plain::` they would belong to the constructor (JLS §15.13).
      if (name === "new" && qualifier.isRaw) {
        return this.reportFunction(node, { kind: "typeArgumentsForNew", corrected: `${qualifier.source}${typeArgs}::new` }, false);
      }
    }

    const { className, type: owner } = qualifier;
    const methods = this.referencedMethods(qualifier, name);
    const isObject = className === null;
    const inJava = owner.kind === "class" && !this.ownClassNames.has(owner.name) ? javaVariants(displayThrowableName(typeToString(owner)), name) : [];
    const isEnumValueOf = name === "valueOf" && owner.kind === "class" && this.classes.get(owner.name)?.isEnum === true;
    const variants = [
      ...inJava.map((m) => ({ ...m, isStatic: m.isStatic || name === "new" })),
      // Every enum also inherits `Enum.valueOf(Class, String)`.
      ...(isEnumValueOf ? [{ isStatic: true, isVarargs: false, count: 2 }] : []),
      ...methods.map(({ params, isStatic, isVarargs }) => ({ isStatic, isVarargs, count: params.length - (isVarargs ? 1 : 0) })),
    ];
    /** How many parameters the method of the interface may have (JLS §15.12.2.1). */
    const canTake = (count: number): boolean => {
      if (variants.length === 0) return true;
      const found = (given: number, isStatic: boolean): boolean => {
        // Java lets `...` stand for any number of values only if no method has exactly `given` parameters.
        const exact = variants.filter((m) => m.count + (m.isVarargs ? 1 : 0) === given);
        const all = exact.length > 0 ? exact : variants.filter((m) => m.isVarargs && m.count <= given);
        return all.some((m) => m.isStatic === isStatic);
      };
      return isObject ? found(count, false) : found(count, true) || found(count - 1, false);
    };
    const [only, ...others] = methods;
    const isExact =
      only !== undefined && others.length === 0 && !only.isVarargs && !only.isGeneric &&
      !(qualifier.isRaw && name === "new") && inJava.length === 0 && !isEnumValueOf;
    // `Map.Entry::getValue` leaves open what the entries contain; the place has to say so.
    const paramTypes =
      !isExact || (qualifier.isRaw && !only.isStatic) ? null : [...(isObject || only.isStatic ? [] : [owner]), ...only.params];

    const known = new Map<string, ReferencedCall | readonly Diagnostic[]>();
    const callFor = (types: readonly JavaType[]): ReferencedCall | readonly Diagnostic[] => {
      const key = types.map(typeKey).join();
      const call = known.get(key) ?? this.findReferencedCall(node, qualifier, name, typeArgs, types);
      known.set(key, call);
      return call;
    };
    const type: FunctionType = {
      kind: "function",
      isLambda: false,
      paramTypes,
      suits: (target) => {
        const signature = this.functional.signatureOf(target);
        if (signature === null || !canTake(signature.params.length)) return false;
        if (paramTypes === null) return true;
        const call = callFor(signature.params);
        if (!("code" in call)) return false;
        return isVoidType(signature.returnType) || isAssignable(signature.returnType, call.type, this.hierarchy);
      },
      resultsFor: (types) => {
        const call = callFor(types);
        return "code" in call ? [call.type] : [];
      },
    };
    this.unsettled.set(makeNodeKey(this.currentUri, node.id), (target) => {
      const signature = this.functionFor(node, target, null, false);
      if (signature === null) return TYPE_ERROR;
      const call = callFor(signature.params);
      if (!("code" in call)) {
        this.diagnostics.push(...this.explainReference(node, name, methods, signature, call));
        return TYPE_ERROR;
      }
      const { returnType } = signature;
      const { code, params, receiver } = call;
      const inner = new LexicalScope(null);
      for (const symbol of [...params, ...(receiver === null ? [] : [receiver])]) inner.vars.set(symbol.name, symbol);
      const reported = this.diagnostics.length;
      const given = this.inGeneratedCode(code, () =>
        isVoidType(returnType)
          ? this.checkExpression(code.node, inner)
          : this.capturedValue(code.node, this.checkExpressionFor(code.node, returnType, inner)),
      );
      this.diagnostics.length = reported;
      if (!isVoidType(returnType) && !isAssignable(returnType, given, this.hierarchy)) {
        const names = { method: this.displayFunction(signature), returnType: describePlace(returnType) };
        return this.reportFunction(node, { kind: "wrongResult", actual: describeType(given), ...names }, false);
      }
      this.setResolvedSymbol(node.id, {
        kind: "function",
        symbol: {
          interfaceType: signature.type,
          method: signature.method,
          methodParams: signature.params,
          returnType,
          throws: signature.throws,
          params,
          body: code.node,
          uri: code.uri,
          isLambda: false,
          ...(receiver !== null ? { receiver: { node: qualifierNode, symbol: receiver } } : {}),
        },
      });
      return signature.type;
    });
    return type;
  }

  /** Whether `Name::new` can create an object; reports it otherwise. */
  private isCreatable(node: SyntaxNode, qualifierNode: SyntaxNode, { className, type }: ReferenceQualifier): boolean {
    if (type.kind === "array" && className !== null) {
      let element: JavaType = type;
      while (element.kind === "array") element = element.element;
      if (this.isKnownAtRunTime(element)) return true;
      this.reportGenericArray(qualifierNode, element);
      return false;
    }
    const cls = type.kind === "class" && type.typeParam === undefined ? this.classes.get(type.name) : undefined;
    if (className !== null && cls !== undefined && !cls.isInterface && cls.isAbstract !== true && cls.isEnum !== true) {
      return this.usableConstructors(node, cls, qualifierNode.span) !== null;
    }
    if (className !== null && (type.kind === "class" && (type.name === "String" || type.name === "Object") && type.typeParam === undefined)) return true;
    if (cls !== undefined) {
      const kindLabel = cls.isInterface ? "Das Interface" : cls.isEnum === true ? "Das Enum" : "Die abstrakte Klasse";
      this.diagnostics.push(
        diagAbstractInstantiation(this.currentUri, qualifierNode.span, this.currentLineIndex, kindLabel, typeToString(type), node.id),
      );
    } else {
      const isTypeParam = type.kind === "class" && type.typeParam !== undefined;
      this.diagnostics.push(
        diagNotCreatable(this.currentUri, qualifierNode.span, this.currentLineIndex, describeType(type), isTypeParam, node.id),
      );
    }
    return false;
  }

  /**
   * The call `Class.name(...)`, `value.name(...)` or `new Class(...)` that a method reference makes
   * for parameters of these types (JLS §15.13.1), or the messages that say why there is none.
   */
  private findReferencedCall(
    node: SyntaxNode,
    qualifier: ReferenceQualifier,
    name: string,
    typeArgs: string,
    types: readonly JavaType[],
  ): ReferencedCall | readonly Diagnostic[] {
    const { className, source, isRaw, type: owner } = qualifier;
    const variables = types.map((_, i) => `$${i}`);
    const attempt = (kind: string, text: string, paramTypes: readonly JavaType[]): (ReferencedCall & { readonly isStatic: boolean }) | readonly Diagnostic[] => {
      const code = parseGeneratedExpression(`${this.currentUri}$${kind}${types.length}:${node.id}`, text);
      if (code === null) return [];
      const symbolOf = (variable: string, type: JavaType): LocalVarSymbol => ({
        name: variable, type, isFinal: true, declNodeId: node.id, span: node.span,
      });
      const params = variables.map((variable, i) => symbolOf(variable, paramTypes[i]!));
      const receiver = qualifier.needsValue ? symbolOf(source, owner) : null;
      const scope = new LexicalScope(null);
      for (const symbol of [...params, ...(receiver === null ? [] : [receiver])]) scope.vars.set(symbol.name, symbol);
      return this.speculate(() => {
        const reported = this.diagnostics.length;
        const type = this.inGeneratedCode(code, () => this.capturedOutside(code.node, this.checkOpen(code.node, scope)));
        const problems = this.diagnostics.slice(reported);
        if (problems.length > 0 || isErrorType(type)) return problems;
        const symbol = this.resolvedSymbols.get(makeNodeKey(code.uri, code.node.id));
        const isStatic = symbol?.kind === "method" ? symbol.symbol.isStatic : kind === "static";
        return { code, params, receiver, type, isStatic };
      }).result;
    };

    if (name === "new") {
      if (owner.kind === "array") return types.length === 1 ? attempt("new", `new ${source.replace(/\[\s*\]/, "[$0]")}`, types) : [];
      return attempt("new", `new ${source}${isRaw ? "<>" : ""}(${variables.join(", ")})`, types);
    }
    if (className === null) {
      const call = attempt("object", `${source}.${typeArgs}${name}(${variables.join(", ")})`, types);
      if (!("code" in call) || !call.isStatic) return call;
      const problem = { kind: "objectForStatic", name: node.text().trim() } as const;
      return [diagFunctionProblem(this.currentUri, node.span, this.currentLineIndex, problem, false, node.id)];
    }

    // `java.lang.Integer::sum` next to an own class `Integer` has no shorter name.
    const isShadowed = isNumberClass(owner) && this.ownClassNames.has(typeToString(owner));
    const asStatic =
      owner.kind === "class" && owner.typeParam === undefined && !isShadowed
        ? attempt("static", `${typeToString(owner)}.${typeArgs}${name}(${variables.join(", ")})`, types)
        : [];
    const [first] = types;
    const receiverType = first === undefined || !isReferenceType(first) ? null : this.receiverTypeOf(owner, isRaw, first);
    const asMethod =
      receiverType !== null && isAssignableStrict(receiverType, first!, this.hierarchy)
        ? attempt("method", `$0.${typeArgs}${name}(${variables.slice(1).join(", ")})`, [receiverType, ...types.slice(1)])
        : [];
    const isStaticCall = "code" in asStatic && asStatic.isStatic;
    const isMethodCall = "code" in asMethod && !asMethod.isStatic;
    // `Integer::toString` for an `Integer`: `Integer.toString(i)` or `i.toString()`? Not every static variant exists here.
    const isAlsoStatic = isMethodCall && types.length === 1 && isWrapperType(owner) && ["hashCode", "toString"].includes(name);
    if ((isStaticCall && isMethodCall) || isAlsoStatic) {
      const problem = { kind: "ambiguousMethod", name: node.text().trim() } as const;
      return [diagFunctionProblem(this.currentUri, node.span, this.currentLineIndex, problem, false, node.id)];
    }
    if (isStaticCall) return asStatic;
    if (isMethodCall) return asMethod;
    return [asMethod, asStatic].flatMap((found) => ("code" in found ? [] : found));
  }

  /** `Box::get` for a `Box<String>` means `Box<String>::get` (JLS §15.13.1). */
  private receiverTypeOf(owner: JavaType, isRaw: boolean, first: JavaType): JavaType {
    if (!isRaw || owner.kind !== "class" || first.kind !== "class") return owner;
    return this.asSuper(first, owner.name) ?? owner;
  }

  /** Why a method reference has no method to call. */
  private explainReference(
    node: SyntaxNode,
    name: string,
    methods: readonly ReferencedMethod[],
    signature: FunctionSignature,
    problems: readonly Diagnostic[],
  ): readonly Diagnostic[] {
    const own = problems.find((d) => d.uri === this.currentUri);
    if (own !== undefined) return [own];
    const unsupported = problems.find((d) => d.category === "UNSUPPORTED_FEATURE") ?? (methods.length === 0 ? problems[0] : undefined);
    if (unsupported !== undefined) return [this.movedTo(node, unsupported)];
    const problem = {
      kind: "noMethod",
      name: node.text().trim(),
      wanted: `(${signature.params.map(describeType).join(", ")})`,
      method: this.displayFunction(signature),
    } as const;
    return [diagFunctionProblem(this.currentUri, node.span, this.currentLineIndex, problem, false, node.id)];
  }

  /** Finds the variant of a built-in method a call means and lets its arguments find their types. */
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

    const isSub = this.hierarchy;
    // JLS §15.12.2.2 Phase 1 (strict invocation without boxing/unboxing) before Phase 2 (loose invocation)
    const strictApplicable = candidates.filter((c) => this.canGiveAll(argNodes, argTypes, getParams(c), isAssignableStrict));
    const applicable =
      strictApplicable.length > 0
        ? strictApplicable
        : candidates.filter((c) => this.canGiveAll(argNodes, argTypes, getParams(c), isAssignable));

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
          argTypes.map(describeType).join(", "),
          nodeId,
        ),
      );
      return null;
    }

    // No applicable overload -> emit TYPE_MISMATCH
    const expectedSig =
      candidates.length === 1
        ? `(${getParams(candidates[0]!).map(describeType).join(", ")})`
        : `passende Argumente für ${displayName}`;
    this.diagnostics.push(
      diagTypeMismatch(
        this.currentUri,
        span,
        this.currentLineIndex,
        expectedSig,
        `(${argTypes.map(describeType).join(", ")})`,
        nodeId,
      ),
    );
    return null;
  }

  private checkNewExpr(node: SyntaxNode, scope: LexicalScope): JavaType {
    const typeNode = node.children().find((c) => c.kind === SyntaxKind.TypeReference);
    const argListNode = findDirectChild(node, SyntaxKind.ArgumentList);
    const argNodes = argListNode ? argListNode.children() : [];
    return this.withArguments(node.id, argNodes, scope, (argTypes) => this.checkNewWith(node, typeNode, argNodes, argTypes));
  }

  private checkNewWith(
    node: SyntaxNode,
    typeNode: SyntaxNode | undefined,
    argNodes: readonly SyntaxNode[],
    argTypes: readonly JavaType[],
  ): JavaType {
    if (!typeNode) return TYPE_ERROR;
    this.writtenTypeArgs(node);
    const className = this.extractTypeReferenceName(typeNode);
    const typeParam = this.typeParameterOf(typeNode, className);
    if (typeParam !== undefined || this.numberClass(className) !== null) {
      const name = className.slice(className.lastIndexOf(".") + 1);
      this.diagnostics.push(diagNotCreatable(this.currentUri, typeNode.span, this.currentLineIndex, name, typeParam !== undefined, node.id));
      return TYPE_ERROR;
    }
    if (this.reportTypeParameter(typeNode, this.currentUri, this.currentLineIndex)) return TYPE_ERROR;
    const typeArgs = this.resolveTypeArguments(typeNode, this.currentUri, this.currentLineIndex, "new");

    if (className === "String") {
      const [textType, ...furtherTypes] = argTypes;
      const canBe = (type: JavaType): boolean => textType !== undefined && this.canGive(argNodes[0]!, textType, type, isAssignableStrict);
      const isText = canBe(TYPE_STRING);
      const isSupported =
        textType === undefined ||
        (furtherTypes.length === 0 && (isText || isCharArrayType(textType) || this.isStringBuilder(textType)));
      const canBeOther = canBe(TYPE_CHAR_ARRAY) || canBe(TYPE_STRING_BUFFER);
      if (furtherTypes.length === 0 && isText && canBeOther && !isErrorType(textType!)) {
        return this.reportAmbiguous(node, "new String", argTypes, typeNode.span);
      }
      if (!isSupported) {
        if (this.isJavaOnlyOverload("new String", argNodes, argTypes)) {
          this.reportUnsupportedOverload(node, "new String", argTypes, typeNode.span);
          return TYPE_ERROR;
        }
        return this.reportArgumentMismatch(node, "(String)", argTypes, typeNode.span);
      }
      if (isText) this.fitArguments(argNodes, argTypes, [TYPE_STRING]);
      return TYPE_STRING;
    }

    const lastPart = typeNode.allElements().at(-1);
    const isDiamond = lastPart instanceof SyntaxNode && lastPart.kind === SyntaxKind.TypeArgumentList && lastPart.children().length === 0;
    const cls = this.classes.get(className);
    const elements = isDiamond ? undefined : typeArgs;
    if (
      (cls !== undefined || className === "Object") &&
      this.reportJavaOnlyOverload(node, `new ${className}`, cls?.constructors ?? [], argNodes, argTypes, typeNode.span, elements)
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

    // `new Box<>(5)`: the types follow from the arguments and the place the object goes to (JLS §15.9.3).
    const calledType = makeClassType(className, typeArgs, undefined, cls.outer);
    const type = isDiamond ? makeClassType(className) : calledType;
    const constructors = this.usableConstructors(node, cls, typeNode.span);
    if (constructors === null) return type;
    const call = this.resolveCall(
      constructors,
      (c): CallSignature =>
        isDiamond
          ? { ...this.constructorSignature(calledType, c), typeParams: cls.typeParams, isDiamond }
          : this.constructorSignature(type, c),
      argNodes,
      argTypes,
      typeNode.span,
      `new ${className}`,
      node.id,
    );
    if (call === null) return type;
    this.setResolvedSymbol(node.id, { kind: "constructor", symbol: call.symbol, ...call.packing });
    return call.returnType;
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

    if (!this.isKnownAtRunTime(baseType)) {
      this.reportGenericArray(baseTypeNode, baseType);
      return TYPE_ERROR;
    }

    let arrType = baseType;
    for (let i = 0; i < dims; i++) arrType = makeArrayType(arrType);

    for (const child of node.children()) {
      if (child === baseTypeNode) continue;
      if (child.kind === SyntaxKind.ArrayInitializer) {
        this.checkInitializer(child, arrType, scope);
      } else {
        this.checkExpressionAt(child, TYPE_INT, scope);
      }
    }
    return arrType;
  }

  /** Whether objects know that they are of this type (JLS §4.7). */
  private isKnownAtRunTime(type: JavaType): boolean {
    if (type.kind === "array") return this.isKnownAtRunTime(type.element);
    if (type.kind !== "class") return true;
    return type.typeParam === undefined && (type.typeArgs ?? []).every(isUnbounded);
  }

  private reportGenericArray(place: SyntaxNode, element: JavaType): void {
    const erased = this.erasedName(element);
    this.diagnostics.push(
      diagGenericArray(this.currentUri, place.span, this.currentLineIndex, describeType(element), erased, place.id),
    );
  }

  private checkArrayAccessExpr(node: SyntaxNode, scope: LexicalScope): JavaType {
    const children = node.children();
    const arrNode = children[0];
    const idxNode = children[1];
    if (!arrNode || !idxNode) return TYPE_ERROR;

    const arrType = this.checkExpression(arrNode, scope);
    this.checkExpressionAt(idxNode, TYPE_INT, scope);

    if (isErrorType(arrType)) return TYPE_ERROR;
    if (arrType.kind !== "array") {
      this.diagnostics.push(
        diagTypeMismatch(this.currentUri, arrNode.span, this.currentLineIndex, "Array", describeType(arrType), arrNode.id),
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
        if (!isBooleanType(unboxedType(t))) {
          this.diagnostics.push(
            diagTypeMismatch(this.currentUri, operand.span, this.currentLineIndex, "boolean", describeType(t), operand.id),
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
        if (!isNumericType(unboxedType(t))) {
          this.diagnostics.push(
            diagTypeMismatch(this.currentUri, operand.span, this.currentLineIndex, "Zahlentyp", describeType(t), operand.id),
          );
          return TYPE_ERROR;
        }
        return unaryNumericPromotion(t);

      case TokenKind.Tilde:
        if (!isIntegralType(unboxedType(t))) {
          this.diagnostics.push(
            diagTypeMismatch(this.currentUri, operand.span, this.currentLineIndex, "Ganzzahltyp", describeType(t), operand.id),
          );
          return TYPE_ERROR;
        }
        return unaryNumericPromotion(t);

      case TokenKind.PlusPlus:
      case TokenKind.MinusMinus:
        if (!this.checkMutationAllowed(operand)) return TYPE_ERROR;
        if (!isNumericType(unboxedType(t))) {
          this.diagnostics.push(
            diagTypeMismatch(this.currentUri, operand.span, this.currentLineIndex, "Zahlentyp", describeType(t), operand.id),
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
    if (!isErrorType(t) && !isNumericType(unboxedType(t))) {
      this.diagnostics.push(
        diagTypeMismatch(this.currentUri, operand.span, this.currentLineIndex, "Zahlentyp", describeType(t), operand.id),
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

    const [a, b] = [unboxedType(this.withoutTypeParam(lhs)), unboxedType(this.withoutTypeParam(rhs))];
    switch (opTok.kind) {
      case TokenKind.Plus:
        if (isText(lhs) || isText(rhs)) {
          if (isVoidType(lhs) || isVoidType(rhs)) {
            this.diagnostics.push(
              diagTypeMismatch(this.currentUri, node.span, this.currentLineIndex, "einen Wert", "void", node.id),
            );
            return TYPE_ERROR;
          }
          return TYPE_STRING;
        }
        if (!isNumericType(a) || !isNumericType(b)) {
          this.diagnostics.push(
            diagTypeMismatch(this.currentUri, node.span, this.currentLineIndex, "Zahl oder String", `${describeType(lhs)} + ${describeType(rhs)}`, node.id),
          );
          return TYPE_ERROR;
        }
        return binaryNumericPromotion(a, b);

      case TokenKind.Minus:
      case TokenKind.Star:
      case TokenKind.Slash:
      case TokenKind.Percent:
        if (!isNumericType(a) || !isNumericType(b)) {
          this.diagnostics.push(
            diagTypeMismatch(this.currentUri, node.span, this.currentLineIndex, "Zahlentyp", `${describeType(lhs)} ${opTok.text} ${describeType(rhs)}`, node.id),
          );
          return TYPE_ERROR;
        }
        return binaryNumericPromotion(a, b);

      case TokenKind.Amp:
      case TokenKind.Pipe:
      case TokenKind.Caret:
        if (isBooleanType(a) && isBooleanType(b)) return TYPE_BOOLEAN;
        if (isIntegralType(a) && isIntegralType(b)) return binaryNumericPromotion(a, b);
        this.diagnostics.push(
          diagTypeMismatch(this.currentUri, node.span, this.currentLineIndex, "Ganzzahl oder boolean", `${describeType(lhs)} ${opTok.text} ${describeType(rhs)}`, node.id),
        );
        return TYPE_ERROR;

      case TokenKind.LtLt:
      case TokenKind.GtGt:
      case TokenKind.GtGtGt:
        if (!isIntegralType(a) || !isIntegralType(b)) {
          this.diagnostics.push(
            diagTypeMismatch(this.currentUri, node.span, this.currentLineIndex, "Ganzzahltyp", `${describeType(lhs)} ${opTok.text} ${describeType(rhs)}`, node.id),
          );
          return TYPE_ERROR;
        }
        return unaryNumericPromotion(a);

      case TokenKind.Lt:
      case TokenKind.LtEq:
      case TokenKind.Gt:
      case TokenKind.GtEq:
        if (!isNumericType(a) || !isNumericType(b)) {
          this.diagnostics.push(
            diagTypeMismatch(this.currentUri, node.span, this.currentLineIndex, "Zahlentyp", `${describeType(lhs)} ${opTok.text} ${describeType(rhs)}`, node.id),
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
        // Two objects are compared as such; the values only count if one side is a simple value (JLS §15.21).
        const compatible =
          isReferenceType(lhs) && isReferenceType(rhs)
            ? this.canCast(settledType(lhs), settledType(rhs)) || this.canCast(settledType(rhs), settledType(lhs))
            : (isNumericType(a) && isNumericType(b)) || (isBooleanType(a) && isBooleanType(b));
        if (!compatible) {
          this.diagnostics.push(
            diagTypeMismatch(this.currentUri, node.span, this.currentLineIndex, describeType(lhs), describeType(rhs), node.id),
          );
        }
        return TYPE_BOOLEAN;
      }

      case TokenKind.AmpAmp:
      case TokenKind.PipePipe:
        if (!isBooleanType(a)) {
          this.diagnostics.push(
            diagTypeMismatch(this.currentUri, lhsNode.span, this.currentLineIndex, "boolean", describeType(lhs), lhsNode.id),
          );
        }
        if (!isBooleanType(b)) {
          this.diagnostics.push(
            diagTypeMismatch(this.currentUri, rhsNode.span, this.currentLineIndex, "boolean", describeType(rhs), rhsNode.id),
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
      this.requireAssignable(rhsNode, lhsType, rhsType);
      return lhsType;
    }

    // Compound assignment: `+=` on String accepts any non-void value; numeric compound accepts numeric
    const isTypeParam = captureOf(lhsType) !== undefined || (lhsType.kind === "class" && lhsType.typeParam !== undefined);
    // The text goes back into the variable like after a cast, so a `T` can take it unless `extends` forbids that.
    const canTakeText = isTypeParam ? this.canCast(lhsType, TYPE_STRING) : isAssignableStrict(lhsType, TYPE_STRING, this.hierarchy);
    if (opTok.kind === TokenKind.PlusAssign && (isText(lhsType) || isText(rhsType)) && canTakeText) {
      if (isVoidType(rhsType)) {
        this.diagnostics.push(
          diagTypeMismatch(this.currentUri, rhsNode.span, this.currentLineIndex, "einen Wert", "void", rhsNode.id),
        );
        return TYPE_ERROR;
      }
      return lhsType;
    }
    const [a, b] = [unboxedType(lhsType), unboxedType(this.withoutTypeParam(rhsType))];
    const isLogical = [TokenKind.AmpAssign, TokenKind.PipeAssign, TokenKind.CaretAssign].some((k) => k === opTok.kind);
    if (isLogical && isBooleanType(a) && isBooleanType(b) && !isTypeParam) return lhsType;
    const isShift = [TokenKind.LtLtAssign, TokenKind.GtGtAssign, TokenKind.GtGtGtAssign].some((k) => k === opTok.kind);
    const fits = isLogical || isShift ? isIntegralType : isNumericType;
    // The result goes back into the object only if it has the right type already: `zeichenObjekt += 1` gives an `int`.
    const result = isShift ? unaryNumericPromotion(a) : binaryNumericPromotion(a, b);
    // Nor does it go into a `T`, whose values may be of a class nobody knows here (JLS §15.26.2).
    if (!fits(a) || !fits(b) || isTypeParam || (isWrapperType(lhsType) && !typesEqual(a, result))) {
      this.reportMismatch(node, lhsType, isTypeParam && isWrapperType(lhsType) ? unboxedType(rhsType) : rhsType);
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

    this.checkExpressionAt(cond, TYPE_BOOLEAN, scope);
    const condFlow = this.getExprFlow(cond.id);
    const t1 = this.checkOpen(thenExpr, this.scopeInside(thenExpr, scope, condFlow.whenTrue));
    const t2 = this.checkOpen(elseExpr, this.scopeInside(elseExpr, scope, condFlow.whenFalse));
    if (elseExpr.kind === SyntaxKind.AssignmentExpr) {
      // Java reads `a ? b : c = 1` as `(a ? b : c) = 1`.
      this.diagnostics.push(diagNotAVariable(this.currentUri, node.span, this.currentLineIndex, node.id));
      return TYPE_ERROR;
    }
    const branches: readonly SwitchResult[] = [{ node: thenExpr, type: t1 }, { node: elseExpr, type: t2 }];
    this.branchesOf.set(makeNodeKey(this.currentUri, node.id), branches);
    return this.typeOfBranches(branches, false);
  }

  private canCast(target: JavaType, source: JavaType): boolean {
    return canCast(target, source, this.hierarchy, this.hierarchy.isInterface, (c) => this.isFinalClass(c));
  }

  private checkCastExpr(node: SyntaxNode, scope: LexicalScope): JavaType {
    const typeNode = node.children().find((c) => isTypeNodeKind(c.kind));
    const exprNode = node.children()[node.children().length - 1];
    if (!typeNode || !exprNode || exprNode === typeNode) return TYPE_ERROR;

    const targetType = this.resolveTypeNode(typeNode, this.currentUri, this.currentLineIndex);
    const openType = this.checkOpen(exprNode, scope);
    // A lambda expression becomes an object of the type in the parentheses (JLS §15.27.3), but not
    // inside of `c ? a : b` or `switch`: these are on their own here (JLS §15.25, §15.28.1).
    if (isOpenFunction(openType) && choicesOf(openType) === undefined) {
      const fitted = this.fitToTarget(exprNode, openType, targetType);
      this.requireAssignable(exprNode, targetType, fitted);
      return isErrorType(fitted) ? TYPE_ERROR : targetType;
    }
    const type = this.withUnknownTypes(exprNode, this.settle(exprNode, openType));
    const sourceType = settledType(type);
    // `(int) smallest()` with `<T extends Comparable<T>>`: nobody knows what it compares with (JLS §5.1.10).
    const isUnknownInside =
      targetType.kind === "primitive" && type.kind === "class" && type.openness === "unknown" && type.typeArgs === undefined &&
      (this.classes.get(type.name)?.typeParams.length ?? 0) > 0;

    if (isUnknownInside || !this.canCast(targetType, sourceType)) {
      this.diagnostics.push(
        diagTypeMismatch(
          this.currentUri,
          node.span,
          this.currentLineIndex,
          describeType(targetType),
          describeType(sourceType),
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
          diagTypeMismatch(this.currentUri, exprNode.span, this.currentLineIndex, "Referenztyp", describeType(exprType), exprNode.id),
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
            `Schreibe die Klasse '${describeType(boxedType(targetType))}' statt '${targetType.name}'.`, typeNode.id,
          ),
        );
        targetType = TYPE_ERROR;
      } else if (isReferenceType(exprType) && exprType.kind !== "null") {
        // `null` fits every type, even one an object would not know at run time (JLS §15.20.2).
        if (!this.canCast(targetType, exprType)) this.reportMismatch(node, targetType, exprType);
        else if (!this.isCheckable(targetType, exprType)) {
          const erased = this.erasedName(targetType);
          this.diagnostics.push(
            diagUncheckableType(this.currentUri, typeNode.span, this.currentLineIndex, describeType(targetType), erased, typeNode.id),
          );
        }
      }
      this.setNodeType(typeNode.id, targetType);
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

  /** Whether an object still knows at run time that it is of this type, or the compiler does (JLS §15.20.2). */
  private isCheckable(target: JavaType, source: JavaType): boolean {
    if (target.kind === "array") return this.isCheckable(target.element, source.kind === "array" ? source.element : TYPE_OBJECT);
    if (target.kind !== "class" || (target.typeArgs === undefined && target.typeParam === undefined)) return true;
    if (target.typeParam !== undefined) return isAssignableStrict(target, source, this.hierarchy);
    const cls = this.classes.get(target.name);
    const from = this.withoutTypeParam(source);
    if (cls === undefined) return false;
    if (from.kind === "class" && this.asSuper(from, target.name)?.typeArgs !== undefined) {
      return isAssignableStrict(target, from, this.hierarchy);
    }
    // `Box<String>` says nothing about the `B` of a `Pair<A, B> extends Box<A>`.
    const known = new Map<string, JavaType>();
    const own = this.ownType(cls);
    for (const name of from.kind === "class" ? [from.name, ...this.superTypesOf(from)] : []) {
      const [pattern, type] = [this.asSuper(own, name), this.asSuper(from as ClassType, name)];
      if (pattern !== null && type?.typeArgs !== undefined) collectTypeArgs(pattern, type, known);
    }
    const fits = (args: readonly JavaType[]): boolean => isAssignableStrict(target, makeClassType(cls.name, args, undefined, cls.outer), this.hierarchy);
    const limits = cls.allTypeParams.map(({ bound }): JavaType => ({ kind: "wildcard", bound, isLower: false }));
    const args = cls.allTypeParams.map(({ key }, i) => known.get(key) ?? limits[i]!);
    // Of a `?` still what stands behind `extends` is known.
    return fits(args) || fits(args.map((arg, i) => (arg.kind === "wildcard" && (arg.bound === null || arg.isLower) ? limits[i]! : arg)));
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
    this.branchesOf.set(makeNodeKey(this.currentUri, node.id), results);
    return this.typeOfBranches(results, true, !isArgument(node));
  }

  private typeOfBranches(branches: readonly SwitchResult[], isSwitch: boolean, canShrink = true): JavaType {
    const type = this.commonResultType(branches, isSwitch, canShrink);
    // Nothing the place could still say matters for them.
    if (choicesOf(type) === undefined) {
      for (const b of branches) isErrorType(type) ? this.fitToTarget(b.node, b.type, TYPE_ERROR) : this.settle(b.node, b.type);
    }
    return type;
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

  /**
   * Type of a `switch` or `c ? a : b` that gives one of these values (JLS §15.25, §15.28.1). In
   * `Object o = c ? 1 : 2.0` the 1 becomes 1.0 first, in a `switch` it stays an `Integer`, and so
   * does the 1 in `c ? id(1) : 2.0`. `canShrink`: 65 may mean 'A' next to a `char`.
   */
  private commonResultType(results: readonly SwitchResult[], isSwitch: boolean, canShrink = true): JavaType {
    for (const { node, type } of results) this.requireValue(node, type);
    const types = results.map((r) => r.type);
    const [first] = types;
    if (first === undefined || types.some((t) => isErrorType(t) || isVoidType(t))) return TYPE_ERROR;

    const isValue = (t: JavaType): boolean => t.kind === "primitive" || isWrapperType(t);
    const hasGenericCall = results.some((r) => this.isGenericCall(r.node));
    const place = isSwitch || hasGenericCall ? { choices: types } : {};
    if (isValue(first) && types.every((t) => typesEqual(t, first))) return { ...settledType(first), ...place } as JavaType;
    const values = types.map((t) => unboxedType(settledType(t)));
    if (values.every(isBooleanType)) return { kind: "primitive", name: "boolean", ...place };
    if (values.every(isNumericType)) {
      // Next to a `char`, a constant `int` that fits is one, too; a `byte` and a `short` give a `short`.
      const small = [TYPE_BYTE, TYPE_SHORT, TYPE_CHAR].find(
        (t) =>
          values.some((v) => typesEqual(v, t)) &&
          results.every(
            (r, i) =>
              isAssignableStrict(t, values[i]!, this.hierarchy) ||
              (canShrink && typesEqual(r.type, TYPE_INT) && this.isFittingConstant(r.node, t)),
          ),
      );
      const common = small ?? values.reduce(binaryNumericPromotion);
      return common.kind === "primitive" ? { ...common, ...place } : common;
    }
    if (!isSwitch && !hasGenericCall) {
      // `c ? 1 : null` is an `Integer` like any other.
      const [boxed, ...others] = types.filter((t) => t.kind !== "null").map(boxedType);
      if (boxed !== undefined && isWrapperType(boxed) && others.every((t) => typesEqual(t, boxed))) return settledType(boxed);
    }
    // Without a place, `c ? listOf() : names` has its type from what both sides are by themselves.
    const common = commonSuperType(types.map(settledType), this.hierarchy);
    return common.kind === "class" || common.kind === "array" ? { ...common, choices: types } : common;
  }

  /** A call whose type `T` the call itself decides about, or `c ? a : b` with one: Java leaves it open if it gives a number. */
  private isGenericCall(node: SyntaxNode): boolean {
    if (node.kind === SyntaxKind.ParenthesizedExpr) return this.isGenericCall(node.children()[0]!);
    const key = makeNodeKey(this.currentUri, node.id);
    if (node.kind === SyntaxKind.TernaryExpr) return this.branchesOf.get(key)?.some((b) => this.isGenericCall(b.node)) === true;
    const sym = this.resolvedSymbols.get(key);
    if (sym?.kind !== "method" || sym.symbol.returnType.kind !== "class") return false;
    const { typeParam } = sym.symbol.returnType;
    return sym.symbol.typeParams?.some((tp) => tp.key === typeParam) === true;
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
    for (const name of classNamesOf(type)) {
      const builtin = this.builtinSuperTypes(name).map((t) => t.name);
      if (builtin.length > 0) classNames.push(name, ...builtin);
      else visit(name, classNames);
    }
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
    if (node.kind === SyntaxKind.LambdaExpr) return false;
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
