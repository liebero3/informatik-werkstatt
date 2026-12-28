/**
 * `@oide/java-engine/semantics` — Clean-Room 2-Phase Java 21 Semantic Analyzer.
 */

export {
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
  TYPE_NUMBER,
  TYPE_OBJECT,
  TYPE_STRING,
  TYPE_VOID,
  binaryNumericPromotion,
  canCast,
  boxedType,
  describeType,
  erasedType,
  isAssignable,
  isAssignableStrict,
  isBooleanType,
  isCharArrayType,
  isErrorType,
  isIntegralType,
  isNumberType,
  isNumericType,
  isParamsMoreSpecific,
  isReferenceType,
  isStringType,
  isVoidType,
  isWrapperType,
  makeArrayType,
  makeClassType,
  sameType,
  allTypesOf,
  isClassItself,
  typeWithMembersOf,
  withoutInterfaces,
  substituteTypeParams,
  typeToString,
  typesEqual,
  typeParamName,
  unaryNumericPromotion,
  unboxedType,
  upperBound,
  withoutCaptures,
  WRAPPER_TYPES,
  isNumberClass,
  numberClassNamed,
  typeIdentity,
  type ClassType,
  type JavaType,
  type PrimitiveName,
  type TypeRelations,
} from "./types.js";

export {
  createSemanticDiagnostic,
  diagBreakContinueOutsideLoop,
  diagCannotExtendFinal,
  diagCyclicInheritance,
  diagCyclicTypeParameter,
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

export { libraryConstantsOf } from "./constants.js";
export {
  displayThrowableName,
  qualifiedLibraryName,
  throwableClassName,
  usesAssertThrows,
  usesExceptions,
  withLibraryNames,
  withQualifiedNames,
} from "./java-throwables.js";

export { INTERFACES_URI, isJavaInterface, JAVA_INTERFACES, libraryInterfaceNames, type JavaInterfaceName } from "./java-interfaces.js";

export { capturesOf } from "./captured-variables.js";

export { lambdaParameters } from "./function-syntax.js";
export { functionInterfaceHeaders, usesFunctions } from "./java-functions.js";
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
  type FunctionSymbol,
  type InitializerSymbol,
  type LocalVarSymbol,
  type MethodSymbol,
  type PackedArguments,
  type ParameterSymbol,
  type ParsedFileUnit,
  type ResolvedSymbol,
  type SemanticModel,
  type SourceFileInput,
  type SyntheticMethodKind,
  type TypeParamSymbol,
} from "./analyzer.js";
export { JUNIT_RUNNER_URI } from "./library-files.js";
