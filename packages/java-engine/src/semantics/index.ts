/**
 * `@oide/java-engine/semantics` — Clean-Room 2-Phase Java 21 Semantic Analyzer.
 */

export {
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
  binaryNumericPromotion,
  canCast,
  computeCallMatchCost,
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
  isVoidType,
  makeArrayType,
  makeClassType,
  allTypesOf,
  isClassItself,
  runtimeType,
  typeWithMembersOf,
  substituteTypeParams,
  typeToString,
  typesEqual,
  unaryNumericPromotion,
  type JavaType,
  type PrimitiveName,
  type SubtypePredicate,
} from "./types.js";

export {
  createSemanticDiagnostic,
  diagBreakContinueOutsideLoop,
  diagCannotExtendFinal,
  diagCyclicInheritance,
  diagDuplicateDeclaration,
  diagFinalMutation,
  diagMissingReturn,
  diagOverloadAmbiguous,
  diagStringEqualityWarning,
  diagTypeMismatch,
  diagUnresolvedSymbol,
  diagUnsupportedJavaClass,
  diagCharInsteadOfString,
  diagRenamedNrwMethod,
  diagUnsupportedJavaMethod,
  diagUnsupportedJavaOverload,
  diagUnsupportedSyntax,
  type SemanticDiagnosticInput,
} from "./diagnostics.js";

export { catchTypeNodes } from "./checked-exceptions.js";
export { findDeclaredTypes } from "./declared-types.js";

export { displayThrowableName, qualifiedLibraryName, throwableClassName, usesAssertThrows, usesExceptions, withLibraryNames, withQualifiedThrowables } from "./java-throwables.js";

export type { ConstantValue } from "./constant-expressions.js";

export { hasBody, MethodResolver } from "./method-resolution.js";

export {
  analyzeProgram,
  makeNodeKey,
  type AnalyzeOptions,
  type BuiltinCallKind,
  type ClassSymbol,
  type ConstructorSymbol,
  type EnumConstantSymbol,
  type FieldSymbol,
  type InitializerSymbol,
  type LocalVarSymbol,
  type MethodSymbol,
  type ParameterSymbol,
  type ParsedFileUnit,
  type ResolvedSymbol,
  type SemanticModel,
  type SourceFileInput,
  type SyntheticMethodKind,
  type TypeParamSymbol,
} from "./analyzer.js";
