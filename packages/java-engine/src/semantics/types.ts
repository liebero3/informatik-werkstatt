/**
 * Algebraic Java 21 Type System for `@oide/java-engine/semantics`.
 *
 * Clean-room MIT implementation. Zero external dependencies, zero DOM types,
 * zero `node:*` imports.
 */

export type PrimitiveName = "int" | "long" | "double" | "boolean" | "char";

/**
 * Only while an expression is checked: the different types of the values of a `switch` or `c ? a : b`,
 * of which each goes to the place itself. An `Object` gets a `Character` or an `Integer`.
 */
type Choices = readonly JavaType[];

/**
 * Only in a type argument and in what comes from it: some type that fits here, but nobody knows which.
 * A `Box<String>` or `Box<Integer>` gives an `Object` and takes nothing but `null` (JLS §4.5.1).
 */
type Unknown = true;

export type JavaType =
  | {
      readonly kind: "primitive";
      readonly name: PrimitiveName;
      readonly choices?: Choices;
    }
  | { readonly kind: "void" }
  | { readonly kind: "null" }
  | {
      readonly kind: "class";
      readonly name: string;
      readonly typeArgs?: readonly JavaType[];
      readonly typeParam?: string;
      readonly choices?: Choices;
      readonly isUnknown?: Unknown;
      /** Other interfaces of the value: `c ? dog : cat` can be an `Animal` and a `Pet` at once (JLS §4.9). */
      readonly alsoIs?: readonly JavaType[];
    }
  | { readonly kind: "array"; readonly element: JavaType; readonly choices?: Choices; readonly isUnknown?: Unknown }
  | { readonly kind: "error" };

type ClassType = Extract<JavaType, { readonly kind: "class" }>;

export const TYPE_INT: JavaType = { kind: "primitive", name: "int" };
export const TYPE_LONG: JavaType = { kind: "primitive", name: "long" };
export const TYPE_DOUBLE: JavaType = { kind: "primitive", name: "double" };
export const TYPE_BOOLEAN: JavaType = { kind: "primitive", name: "boolean" };
export const TYPE_CHAR: JavaType = { kind: "primitive", name: "char" };
export const TYPE_VOID: JavaType = { kind: "void" };
export const TYPE_NULL: JavaType = { kind: "null" };
export const TYPE_ERROR: JavaType = { kind: "error" };
export const TYPE_STRING: JavaType = { kind: "class", name: "String" };
export const TYPE_OBJECT: JavaType = { kind: "class", name: "Object" };
export const TYPE_INTEGER: JavaType = { kind: "class", name: "Integer" };

const PRIMITIVE_TYPES: Readonly<Record<PrimitiveName, JavaType>> = {
  int: TYPE_INT,
  long: TYPE_LONG,
  double: TYPE_DOUBLE,
  boolean: TYPE_BOOLEAN,
  char: TYPE_CHAR,
};

/** The type without what only matters while its expression is checked. */
export function settledType(type: JavaType): JavaType {
  if (type.kind === "array") {
    const element = settledType(type.element);
    return element === type.element && choicesOf(type) === undefined && !isUnknown(type) ? type : makeArrayType(element);
  }
  if (choicesOf(type) === undefined && !isUnknown(type)) return type;
  if (type.kind === "primitive") return PRIMITIVE_TYPES[type.name];
  return type.kind === "class" ? withInterfaces(makeClassType(type.name, type.typeArgs, type.typeParam), type.alsoIs) : type;
}

export function withInterfaces(type: JavaType, alsoIs: readonly JavaType[] = []): JavaType {
  return type.kind === "class" && alsoIs.length > 0 ? { ...type, alsoIs } : type;
}

/** The type itself and its other interfaces. Whoever looks for what a value can do or fits needs all of them. */
export function allTypesOf(type: JavaType): readonly JavaType[] {
  return type.kind === "class" && type.alsoIs !== undefined ? [type, ...type.alsoIs] : [type];
}

/** The names of the class and the interfaces in which the members of a value are. */
export function classNamesOf(type: JavaType): readonly string[] {
  return allTypesOf(type).flatMap((t) => (t.kind === "class" ? [t.name] : []));
}

/** The one of `allTypesOf(type)` that has the members of the class `className`. */
export function typeWithMembersOf(type: JavaType, className: string, isSubtype: SubtypePredicate): ClassType | undefined {
  return allTypesOf(type).find((t): t is ClassType => t.kind === "class" && isSubtype(t.name, className));
}

/** What is left of the type while the program runs: only the first class, without type arguments (JLS §4.6). */
export function runtimeType(type: JavaType): JavaType {
  if (type.kind === "array") {
    const element = runtimeType(type.element);
    return element === type.element && !isUnknown(type) ? type : makeArrayType(element);
  }
  return type.kind !== "class" || (isClassItself(type) && type.typeArgs === undefined) ? type : makeClassType(type.name);
}

/** Not for `A & I`, `T extends A` or `? extends A`: those are no `A` and have no `private` members (JLS §4.4, §4.9). */
export function isClassItself(type: JavaType): boolean {
  return type.kind === "class" && type.alsoIs === undefined && type.typeParam === undefined && !isUnknown(type);
}

export function choicesOf(type: JavaType): readonly JavaType[] | undefined {
  return type.kind === "primitive" || type.kind === "class" || type.kind === "array" ? type.choices : undefined;
}

function isUnknown(type: JavaType): boolean {
  return (type.kind === "class" || type.kind === "array") && type.isUnknown === true;
}

/** `Box<String> b` does not take a box of which nobody knows what is in it. `Object` may be written as `?`. */
function wantsKnownArgs(target: JavaType, source: JavaType): boolean {
  if (target.kind !== "class" || source.kind !== "class" || target.name !== source.name) return false;
  return target.typeArgs?.some((arg, i) => {
    const own = source.typeArgs?.[i];
    return own !== undefined && isUnknown(own) && !isUnknown(arg) && !typesEqual(arg, TYPE_OBJECT);
  }) ?? false;
}

/** Whether `type` itself or what is stored in an array of it is unknown. */
function takesOnlyNull(type: JavaType): boolean {
  return isUnknown(type) || (type.kind === "array" && takesOnlyNull(type.element));
}

export function isIntegerType(t: JavaType): boolean {
  return t.kind === "class" && t.name === "Integer";
}

export function makeClassType(
  name: string,
  typeArgs?: readonly JavaType[],
  typeParam?: string,
): JavaType {
  if ((typeArgs === undefined || typeArgs.length === 0) && typeParam === undefined) {
    if (name === "String" || name === "java.lang.String") return TYPE_STRING;
    if (name === "Object" || name === "java.lang.Object") return TYPE_OBJECT;
    if (name === "Integer" || name === "java.lang.Integer") return TYPE_INTEGER;
  }
  return {
    kind: "class",
    name:
      name === "java.lang.String"
        ? "String"
        : name === "java.lang.Object"
          ? "Object"
          : name === "java.lang.Integer"
            ? "Integer"
            : name,
    ...(typeArgs !== undefined && typeArgs.length > 0 ? { typeArgs } : {}),
    ...(typeParam !== undefined ? { typeParam } : {}),
  };
}

export function substituteTypeParams(
  type: JavaType,
  subst: ReadonlyMap<string, JavaType>,
): JavaType {
  if (subst.size === 0) return type;
  if (type.kind === "array") {
    const nextElem = substituteTypeParams(type.element, subst);
    return nextElem === type.element ? type : makeArrayType(nextElem);
  }
  if (type.kind === "class") {
    if (type.typeParam !== undefined) {
      const mapped = subst.get(type.typeParam);
      if (mapped !== undefined) return mapped;
    }
    if (type.typeArgs !== undefined && type.typeArgs.length > 0) {
      let changed = false;
      const nextArgs = type.typeArgs.map((arg) => {
        const sub = substituteTypeParams(arg, subst);
        if (sub !== arg) changed = true;
        return sub;
      });
      if (changed) {
        return makeClassType(type.name, nextArgs, type.typeParam);
      }
    }
  }
  return type;
}

export function makeArrayType(element: JavaType): JavaType {
  return { kind: "array", element };
}

export function isErrorType(t: JavaType): boolean {
  return t.kind === "error";
}

export function isVoidType(t: JavaType): boolean {
  return t.kind === "void";
}

export function isBooleanType(t: JavaType): boolean {
  return t.kind === "primitive" && t.name === "boolean";
}

export function isIntegralType(t: JavaType): boolean {
  return (
    t.kind === "primitive" &&
    (t.name === "int" || t.name === "long" || t.name === "char")
  );
}

export function isNumericType(t: JavaType): boolean {
  return (
    t.kind === "primitive" &&
    (t.name === "int" || t.name === "long" || t.name === "double" || t.name === "char")
  );
}

export function isReferenceType(t: JavaType): boolean {
  return t.kind === "class" || t.kind === "array" || t.kind === "null";
}

export function isStringType(t: JavaType): boolean {
  return t.kind === "class" && t.name === "String";
}

export function isCharArrayType(t: JavaType): boolean {
  return t.kind === "array" && t.element.kind === "primitive" && t.element.name === "char";
}

export function typeToString(t: JavaType): string {
  switch (t.kind) {
    case "primitive":
      return t.name;
    case "void":
      return "void";
    case "null":
      return "null";
    case "class": {
      const own = t.typeArgs?.some(isUnknown) ? `${t.name}<${t.typeArgs.map(typeToString).join(", ")}>` : t.name;
      const name = [own, ...(t.alsoIs ?? []).map(typeToString)].join(" & ");
      if (!isUnknown(t)) return name;
      return name === "Object" ? "?" : `? extends ${name}`;
    }
    case "array": {
      const element = typeToString(t.element);
      return `${isUnknown(t) ? "? extends " : ""}${allTypesOf(t.element).length > 1 ? `(${element})` : element}[]`;
    }
    case "error":
      return "<error>";
  }
}

export function typesEqual(a: JavaType, b: JavaType): boolean {
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case "primitive":
      return a.name === (b as { readonly kind: "primitive"; readonly name: PrimitiveName }).name;
    case "class":
      return a.name === (b as { readonly kind: "class"; readonly name: string }).name;
    case "array":
      return typesEqual(a.element, (b as { readonly kind: "array"; readonly element: JavaType }).element);
    default:
      return true;
  }
}

/** Like `typesEqual`, but also compares the type arguments. */
export function typesIdentical(a: JavaType, b: JavaType): boolean {
  if (a.kind === "array" && b.kind === "array") return isUnknown(a) === isUnknown(b) && typesIdentical(a.element, b.element);
  if (a.kind !== "class" || b.kind !== "class") return typesEqual(a, b);
  return (
    a.name === b.name &&
    a.typeParam === b.typeParam &&
    isUnknown(a) === isUnknown(b) &&
    allIdentical(a.typeArgs, b.typeArgs) &&
    allIdentical(a.alsoIs, b.alsoIs)
  );
}

export function allIdentical(a: readonly JavaType[] = [], b: readonly JavaType[] = []): boolean {
  return a.length === b.length && a.every((type, i) => typesIdentical(type, b[i]!));
}

const WRAPPER_NAMES: Readonly<Record<PrimitiveName, string>> = {
  boolean: "Boolean",
  char: "Character",
  int: "Integer",
  long: "Long",
  double: "Double",
};

/** The class for objects with a value of the primitive type. */
export function wrapperNameOf(name: PrimitiveName): string {
  return WRAPPER_NAMES[name];
}

export type SubtypePredicate = (subClassName: string, superClassName: string) => boolean;

/**
 * Primitive widening rank (JLS §5.1.2):
 * `char -> int -> long -> double`
 */
function primitiveWideningRank(name: PrimitiveName): number {
  switch (name) {
    case "char":
      return 1;
    case "int":
      return 2;
    case "long":
      return 3;
    case "double":
      return 4;
    case "boolean":
      return -1;
  }
}

/**
 * Check whether a value of type `source` can be assigned to a slot of type `target`
 * via strict conversion (identity, primitive widening, null conversion, or reference subtyping;
 * NO boxing/unboxing — JLS §15.12.2.2 Phase 1).
 */
export function isAssignableStrict(
  target: JavaType,
  source: JavaType,
  isSubtype: SubtypePredicate,
): boolean {
  if (target.kind === "error" || source.kind === "error") {
    return true;
  }
  const choices = choicesOf(source);
  if (choices !== undefined) return choices.every((choice) => isAssignableStrict(target, choice, isSubtype));
  if (takesOnlyNull(target)) return source.kind === "null";
  if (allTypesOf(source).some((t) => wantsKnownArgs(target, t))) return false;
  if (allTypesOf(target).some((t) => t !== target && !isAssignableStrict(t, source, isSubtype))) return false;
  // Before `typesEqual`, which only compares names.
  if (target.kind === "array" && source.kind === "array" && target.element.kind !== "primitive") {
    return source.element.kind !== "primitive" && isAssignableStrict(target.element, source.element, isSubtype);
  }
  if (typesEqual(target, source)) {
    return true;
  }
  if (target.kind === "primitive" && source.kind === "primitive") {
    const tr = primitiveWideningRank(target.name);
    const sr = primitiveWideningRank(source.name);
    return tr > 0 && sr > 0 && sr < tr;
  }
  if (source.kind === "null") {
    return target.kind === "class" || target.kind === "array";
  }
  if (target.kind === "class" && target.name === "Object") {
    return source.kind === "class" || source.kind === "array";
  }
  if (target.kind === "class" && source.kind === "class") {
    return typeWithMembersOf(source, target.name, isSubtype) !== undefined;
  }
  return false;
}

/**
 * Check whether a value of type `source` can be assigned to a slot of type `target`
 * via identity, primitive widening, boxing/unboxing, null conversion, or reference subtyping (JLS §5.2).
 */
export function isAssignable(
  target: JavaType,
  source: JavaType,
  isSubtype: SubtypePredicate,
): boolean {
  const choices = choicesOf(source);
  if (choices !== undefined) return choices.every((choice) => isAssignable(target, choice, isSubtype));
  if (isAssignableStrict(target, source, isSubtype)) {
    return true;
  }
  if (takesOnlyNull(target)) return false;
  // JLS §5.1.7 / §5.1.8: Boxing (`int` -> `Integer` / `Object`) & unboxing (`Integer` -> `int`/`long`/`double`)
  if (
    source.kind === "primitive" &&
    source.name === "int" &&
    target.kind === "class" &&
    (target.name === "Integer" || target.name === "Object")
  ) {
    return true;
  }
  if (
    source.kind === "class" &&
    source.name === "Integer" &&
    target.kind === "primitive" &&
    (target.name === "int" || target.name === "long" || target.name === "double")
  ) {
    return true;
  }
  return false;
}

/**
 * Check whether an explicit cast `(target) source` is valid in Java (JLS §5.5).
 */
export function canCast(
  target: JavaType,
  source: JavaType,
  isSubtype: SubtypePredicate,
  isInterface?: (className: string) => boolean,
  isFinalClass?: (className: string) => boolean,
): boolean {
  if (target.kind === "error" || source.kind === "error") {
    return true;
  }
  if (typesEqual(target, source)) {
    return true;
  }
  if (isNumericType(target) && isNumericType(source)) {
    return true;
  }
  if (isAssignable(target, source, isSubtype) || isAssignable(source, target, isSubtype)) {
    return true;
  }
  if (target.kind === "array" && source.kind === "array") {
    const isPrimitive = target.element.kind === "primitive" || source.element.kind === "primitive";
    return !isPrimitive && canCast(target.element, source.element, isSubtype, isInterface, isFinalClass);
  }
  // JLS §5.5.1: Narrowing reference conversion between interfaces and non-final classes
  if (target.kind === "class" && source.kind === "class" && isInterface !== undefined) {
    const isOpenInterface = (a: string, b: string): boolean => isInterface(a) && !(isFinalClass?.(b) ?? false);
    const canBeBoth = (a: string, b: string): boolean =>
      isSubtype(a, b) || isSubtype(b, a) || isOpenInterface(a, b) || isOpenInterface(b, a);
    return classNamesOf(target).every((a) => classNamesOf(source).every((b) => canBeBoth(a, b)));
  }
  return false;
}

/** Unary numeric promotion (JLS §5.6.1): `char` and `Integer` promote to `int`. */
export function unaryNumericPromotion(t: JavaType): JavaType {
  if (t.kind === "error") return TYPE_ERROR;
  if (t.kind === "primitive" && t.name === "char") return TYPE_INT;
  if (isIntegerType(t)) return TYPE_INT;
  return t;
}

/** Binary numeric promotion (JLS §5.6.2). */
export function binaryNumericPromotion(a: JavaType, b: JavaType): JavaType {
  if (a.kind === "error" || b.kind === "error") return TYPE_ERROR;
  const ua = isIntegerType(a) ? TYPE_INT : a;
  const ub = isIntegerType(b) ? TYPE_INT : b;
  if (
    (ua.kind === "primitive" && ua.name === "double") ||
    (ub.kind === "primitive" && ub.name === "double")
  ) {
    return TYPE_DOUBLE;
  }
  if (
    (ua.kind === "primitive" && ua.name === "long") ||
    (ub.kind === "primitive" && ub.name === "long")
  ) {
    return TYPE_LONG;
  }
  return TYPE_INT;
}

/**
 * Check whether an argument list is strictly applicable (NO boxing/unboxing, JLS §15.12.2.2 Phase 1).
 */
export function isParamsApplicableStrict(
  paramTypes: readonly JavaType[],
  argTypes: readonly JavaType[],
  isSubtype: SubtypePredicate,
): boolean {
  if (paramTypes.length !== argTypes.length) return false;
  for (let i = 0; i < paramTypes.length; i++) {
    const p = paramTypes[i]!;
    const a = argTypes[i]!;
    if (p.kind === "error" || a.kind === "error") continue;
    if (!isAssignableStrict(p, a, isSubtype)) return false;
  }
  return true;
}

/**
 * Check whether an argument list is applicable to a parameter list via
 * identity, primitive widening, boxing/unboxing, null conversion, or reference subtyping (JLS §15.12.2.3).
 */
export function isParamsApplicable(
  paramTypes: readonly JavaType[],
  argTypes: readonly JavaType[],
  isSubtype: SubtypePredicate,
): boolean {
  if (paramTypes.length !== argTypes.length) return false;
  for (let i = 0; i < paramTypes.length; i++) {
    const p = paramTypes[i]!;
    const a = argTypes[i]!;
    if (p.kind === "error" || a.kind === "error") continue;
    if (!isAssignable(p, a, isSubtype)) return false;
  }
  return true;
}

/**
 * JLS §15.12.2.5 pairwise specificity: returns `true` iff every parameter type
 * of `moreSpecific` is strictly assignable (without boxing) to the corresponding parameter type of `lessSpecific`.
 */
export function isParamsMoreSpecific(
  moreSpecific: readonly JavaType[],
  lessSpecific: readonly JavaType[],
  isSubtype: SubtypePredicate,
): boolean {
  if (moreSpecific.length !== lessSpecific.length) return false;
  for (let i = 0; i < moreSpecific.length; i++) {
    if (!isAssignableStrict(lessSpecific[i]!, moreSpecific[i]!, isSubtype)) {
      return false;
    }
  }
  return true;
}

/**
 * Compute overload match distance between parameter types and argument types.
 * Returns `-1` if not applicable, `0` for exact match, or positive cost for widening/subtyping.
 */
export function computeCallMatchCost(
  paramTypes: readonly JavaType[],
  argTypes: readonly JavaType[],
  isSubtype: SubtypePredicate,
): number {
  if (paramTypes.length !== argTypes.length) return -1;
  let cost = 0;
  for (let i = 0; i < paramTypes.length; i++) {
    const p = paramTypes[i]!;
    const a = argTypes[i]!;
    if (p.kind === "error" || a.kind === "error") {
      continue;
    }
    if (typesEqual(p, a)) {
      continue;
    }
    if (!isAssignable(p, a, isSubtype)) {
      return -1;
    }
    if (p.kind === "primitive" && a.kind === "primitive") {
      cost += primitiveWideningRank(p.name) - primitiveWideningRank(a.name);
    } else if (p.kind === "class" && p.name === "Object") {
      cost += 10;
    } else {
      cost += 2;
    }
  }
  return cost;
}
