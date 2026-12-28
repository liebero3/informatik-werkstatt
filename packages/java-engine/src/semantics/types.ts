/**
 * Algebraic Java 21 Type System for `@oide/java-engine/semantics`.
 *
 * Clean-room MIT implementation. Zero external dependencies, zero DOM types,
 * zero `node:*` imports.
 */


export type PrimitiveName = "byte" | "short" | "int" | "long" | "double" | "boolean" | "char";

interface PrimitiveType {
  readonly kind: "primitive";
  readonly name: PrimitiveName;
  /** See `ClassType`; only `switch` has them. */
  readonly choices?: readonly JavaType[];
}

/** A class whose type parameters its inner classes can use as well. */
export interface OuterClass {
  readonly name: string;
  /** `key` of each type parameter. */
  readonly typeParams: readonly string[];
}

export interface ClassType {
  readonly kind: "class";
  /**
   * Of a type parameter: the class its values are treated as, `Object` without `extends`. The
   * wrapper classes and `Number` have their full name here: `Long` alone is a class of the program.
   */
  readonly name: string;
  /**
   * Missing for classes without type parameters and for raw types. Behind its own ones an inner class
   * has those of the classes in `outer`: `[String]` for `Chain<String>.Node` (JLS §4.5).
   */
  readonly typeArgs?: readonly JavaType[];
  /** The generic classes around an inner class, from the inside to the outside. */
  readonly outer?: readonly OuterClass[];
  /** Other interfaces of the value: `c ? dog : cat` can be an `Animal` and a `Pet` at once (JLS §4.9). */
  readonly alsoIs?: readonly ClassType[];
  /** The value has the unknown type with this `limit`, as `box.value` of a `Box<?>` has. */
  readonly limitOf?: () => JavaType;
  /** `key` of the type parameter this type is. */
  readonly typeParam?: string;
  /** Only the wrapper classes of Java have it, not an own class of the same name. */
  readonly wraps?: PrimitiveName;
  /**
   * Only while an expression is checked: its place still decides about the type arguments.
   * "unknown": nothing else says anything about them, as in `new Name<>()`.
   */
  readonly openness?: "adjustable" | "unknown";
  /** Only while an expression is checked: the types of `a` and `b` in `c ? a : b`, of which each goes to the place itself. */
  readonly choices?: readonly JavaType[];
  /** What a number and a text have in common: at run time Java treats it as another interface than `Comparable`. */
  readonly isMixture?: boolean;
}

export type JavaType =
  | PrimitiveType
  | { readonly kind: "void" }
  | { readonly kind: "null" }
  | ClassType
  /**
   * Only as a type argument: `?`, `? extends Bound` or `? super Bound`. `limit`: what stands
   * behind `extends` of the type parameter itself, where `?` and `? super Bound` need it; a function,
   * because a `Box<?>` for `class Box<T extends ArrayList<T>>` never ends.
   * `fixed`: stands for one certain type nobody knows, as in what `box.list = ...` takes for a
   * `Box<?>` with an `ArrayList<T> list` (JLS §5.1.10); here the key of `T`. `origin`: the same for
   * a value read from the box, both `?` in the `Pair<T, T>` of a `Box<?>` stand for one type.
   * `of`: the unknown `T` behind `? super T` or `? extends T`, of which `bound` only says what a reader knows.
   */
  | {
      readonly kind: "wildcard";
      readonly bound: JavaType | null;
      readonly isLower: boolean;
      readonly limit?: () => JavaType;
      readonly fixed?: string;
      readonly origin?: string;
      readonly of?: Wildcard;
    }
  | {
      readonly kind: "array";
      readonly element: JavaType;
      /** See `ClassType`, e.g. `T[] make(T... values)` without values. */
      readonly openness?: "unknown";
      readonly choices?: readonly JavaType[];
    }
  | { readonly kind: "error" };

export type Wildcard = Extract<JavaType, { readonly kind: "wildcard" }>;

export const TYPE_BYTE: JavaType = { kind: "primitive", name: "byte" };
export const TYPE_SHORT: JavaType = { kind: "primitive", name: "short" };
export const TYPE_INT: JavaType = { kind: "primitive", name: "int" };
export const TYPE_LONG: JavaType = { kind: "primitive", name: "long" };
export const TYPE_DOUBLE: JavaType = { kind: "primitive", name: "double" };
export const TYPE_BOOLEAN: JavaType = { kind: "primitive", name: "boolean" };
export const TYPE_CHAR: JavaType = { kind: "primitive", name: "char" };
export const TYPE_VOID: JavaType = { kind: "void" };
export const TYPE_NULL: JavaType = { kind: "null" };
export const TYPE_ERROR: JavaType = { kind: "error" };
export const TYPE_STRING: ClassType = { kind: "class", name: "String" };
export const TYPE_OBJECT: ClassType = { kind: "class", name: "Object" };
export const TYPE_NUMBER: ClassType = { kind: "class", name: "java.lang.Number" };

/** The wrapper class of each primitive type (JLS §5.1.7). */
export const WRAPPER_TYPES: Readonly<Record<PrimitiveName, ClassType>> = {
  byte: { kind: "class", name: "java.lang.Byte", wraps: "byte" },
  short: { kind: "class", name: "java.lang.Short", wraps: "short" },
  int: { kind: "class", name: "java.lang.Integer", wraps: "int" },
  long: { kind: "class", name: "java.lang.Long", wraps: "long" },
  double: { kind: "class", name: "java.lang.Double", wraps: "double" },
  char: { kind: "class", name: "java.lang.Character", wraps: "char" },
  boolean: { kind: "class", name: "java.lang.Boolean", wraps: "boolean" },
};
export const TYPE_INTEGER: ClassType = WRAPPER_TYPES.int;

const PRIMITIVE_TYPES: Readonly<Record<PrimitiveName, JavaType>> = {
  byte: TYPE_BYTE,
  short: TYPE_SHORT,
  int: TYPE_INT,
  long: TYPE_LONG,
  double: TYPE_DOUBLE,
  char: TYPE_CHAR,
  boolean: TYPE_BOOLEAN,
};

const NUMBER_CLASSES: ReadonlyMap<string, ClassType> = new Map(
  [TYPE_NUMBER, ...Object.values(WRAPPER_TYPES)].map((type) => [type.name, type]),
);

/** The wrapper class of Java or `Number` with this name in the program, e.g. `Long` or `java.lang.Long`. */
export function numberClassNamed(name: string): ClassType | null {
  return NUMBER_CLASSES.get(name) ?? NUMBER_CLASSES.get(`java.lang.${name}`) ?? null;
}

export function isWrapperType(t: JavaType): boolean {
  return t.kind === "class" && t.wraps !== undefined;
}

/** `int` for `Integer`; every other type stays what it is. */
export function unboxedType(t: JavaType): JavaType {
  return t.kind === "class" && t.wraps !== undefined ? PRIMITIVE_TYPES[t.wraps] : t;
}

/** `Integer` for `int`; every other type stays what it is. */
export function boxedType(t: JavaType): JavaType {
  return t.kind === "primitive" ? WRAPPER_TYPES[t.name] : t;
}

export function isNumberType(t: JavaType): boolean {
  return t.kind === "class" && t.name === TYPE_NUMBER.name && t.typeParam === undefined;
}

export function makeClassType(
  name: string,
  typeArgs?: readonly JavaType[],
  typeParam?: string,
  outer?: readonly OuterClass[],
): ClassType {
  const simpleName = /^java\.lang\.(?:String|Object)$/.test(name) ? name.slice("java.lang.".length) : name;
  if ((typeArgs === undefined || typeArgs.length === 0) && typeParam === undefined) {
    if (simpleName === "String") return TYPE_STRING;
    if (simpleName === "Object") return TYPE_OBJECT;
    const numberClass = NUMBER_CLASSES.get(name);
    if (numberClass !== undefined) return numberClass;
  }
  return {
    kind: "class",
    name: simpleName,
    ...(typeArgs !== undefined && typeArgs.length > 0 ? { typeArgs } : {}),
    ...(typeParam !== undefined ? { typeParam } : {}),
    ...(typeArgs !== undefined && outer !== undefined && outer.length > 0 ? { outer } : {}),
  };
}

export function withInterfaces(type: ClassType, alsoIs: readonly ClassType[]): ClassType {
  return alsoIs.length > 0 ? { ...type, alsoIs } : type;
}

/** The type and its other interfaces one by one. Whoever looks for what a value can do or fits needs all of them. */
export function allTypesOf(type: JavaType): readonly JavaType[] {
  if (type.kind !== "class" || type.alsoIs === undefined) return [type];
  const { alsoIs, ...first } = type;
  return [first, ...alsoIs];
}

/** `A` for `A & I`, also as what is stored in an array. */
export function withoutInterfaces(type: JavaType): JavaType {
  if (type.kind !== "array") return allTypesOf(type)[0]!;
  const element = withoutInterfaces(type.element);
  return element === type.element ? type : { ...type, element };
}

/** The names of the class and the interfaces in which the members of a value are. */
export function classNamesOf(type: JavaType): readonly string[] {
  return allTypesOf(type).flatMap((t) => (t.kind === "class" ? [t.name] : []));
}

/** The one of `allTypesOf(type)` that has the members of the class `className`. */
export function typeWithMembersOf(
  type: JavaType,
  className: string,
  isSubclass: (sub: string, sup: string) => boolean,
): ClassType | undefined {
  return allTypesOf(type).find((t): t is ClassType => t.kind === "class" && isSubclass(t.name, className));
}

/** Not for `A & I`, `T extends A` or `? extends A`: those are no `A` and have no `private` members (JLS §4.4, §4.9). */
export function isClassItself(type: JavaType): boolean {
  return type.kind === "class" && type.alsoIs === undefined && type.typeParam === undefined && type.limitOf === undefined;
}

/** The types of the values between which `c ? a : b` or `switch` chooses, if they go to its place one by one. */
export function choicesOf(type: JavaType): readonly JavaType[] | undefined {
  return type.kind === "class" || type.kind === "primitive" || type.kind === "array" ? type.choices : undefined;
}

/** The type without what only matters while its expression is checked. */
export function settledType(type: JavaType): JavaType {
  if (type.kind === "primitive") return type.choices === undefined ? type : PRIMITIVE_TYPES[type.name];
  if (type.kind !== "class" && type.kind !== "array") return type;
  if (type.openness === undefined && type.choices === undefined) return type;
  const { openness: _openness, choices: _choices, ...settled } = type;
  return settled;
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
  if (type.kind === "wildcard") {
    const bound = type.bound === null ? null : substituteTypeParams(type.bound, subst);
    if (bound === type.bound || bound === null) return type;
    // `? extends T` for a `T` that is itself unknown is just as unknown.
    if (bound.kind === "wildcard") {
      if (bound.fixed === undefined) {
        // What fits `extends` of the `T` says something about `? extends T`, but nothing about `? super T`.
        if (type.isLower) return { ...type, bound: bound.isLower ? bound.bound : null, of: bound };
        return bound.isLower ? { ...type, bound: bound.limit?.() ?? null, of: bound } : bound;
      }
      // An `ArrayList<? super T>` for a `Box<? extends Number>` has to take every `Number` to be sure.
      if (type.isLower) return { ...type, bound: upperBound(bound) };
      return bound.isLower ? { ...type, bound: bound.bound } : bound;
    }
    return { ...type, bound };
  }
  if (type.kind === "class") {
    if (type.alsoIs !== undefined) {
      const [first, ...alsoIs] = allTypesOf(type).map((t) => substituteTypeParams(t, subst));
      return withInterfaces(first as ClassType, alsoIs as ClassType[]);
    }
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
        return makeClassType(type.name, nextArgs, type.typeParam, type.outer);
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
  return isNumericType(t) && !typesEqual(t, TYPE_DOUBLE);
}

export function isNumericType(t: JavaType): boolean {
  return t.kind === "primitive" && t.name !== "boolean";
}

export function isReferenceType(t: JavaType): boolean {
  return t.kind === "class" || t.kind === "array" || t.kind === "null";
}

/** `extends` and `super` in `? extends A` count as well. */
export function mentionsTypeParam(type: JavaType, keys: ReadonlySet<string>): boolean {
  switch (type.kind) {
    case "array":
      return mentionsTypeParam(type.element, keys);
    case "wildcard":
      return type.bound !== null && mentionsTypeParam(type.bound, keys);
    case "class":
      return (
        (type.typeParam !== undefined && keys.has(type.typeParam)) ||
        [...(type.typeArgs ?? []), ...(type.alsoIs ?? [])].some((part) => mentionsTypeParam(part, keys))
      );
    default:
      return false;
  }
}

/** Whether a part of it is one certain type nobody knows, see `fixed`. */
export function hasFixedType(type: JavaType): boolean {
  if (type.kind === "array") return hasFixedType(type.element);
  if (type.kind === "wildcard") return type.fixed !== undefined || (type.bound !== null && hasFixedType(type.bound));
  return type.kind === "class" && [...(type.typeArgs ?? []), ...(type.alsoIs ?? [])].some(hasFixedType);
}

export function isStringType(t: JavaType): boolean {
  return t.kind === "class" && t.name === "String";
}

export function isCharArrayType(t: JavaType): boolean {
  return t.kind === "array" && t.element.kind === "primitive" && t.element.name === "char";
}

/** A wrapper class of Java or `Number`, also as what a type parameter `extends`; never a class of the program. */
export function isNumberClass(t: JavaType): boolean {
  return t.kind === "class" && NUMBER_CLASSES.has(t.name);
}

/** `Long` for the class of Java, too. */
function simpleClassName(t: ClassType): string {
  return isNumberClass(t) ? t.name.slice("java.lang.".length) : t.name;
}

/** Tells erased types apart, even a class of the program from the one of Java with the same name. */
export function typeIdentity(t: JavaType): string {
  if (t.kind === "array") return `${typeIdentity(t.element)}[]`;
  return t.kind === "class" ? t.name : typeToString(t);
}

/** Name of the erased type, as it stands in signatures: `ArrayList` for `ArrayList<String>`. */
export function typeToString(t: JavaType): string {
  switch (t.kind) {
    case "primitive":
      return t.name;
    case "void":
      return "void";
    case "null":
      return "null";
    case "class":
      return simpleClassName(t);
    case "wildcard":
      return "?";
    case "array":
      return `${typeToString(t.element)}[]`;
    case "error":
      return "<error>";
  }
}

/** The name of the type parameter with this `key`. */
export function typeParamName(key: string): string {
  return key.slice(key.lastIndexOf(".") + 1);
}

/** How many type arguments of an inner class are those of the classes around it. */
export function outerParamCount(outer: readonly OuterClass[] | undefined): number {
  return (outer ?? []).reduce((count, cls) => count + cls.typeParams.length, 0);
}

/** `Chain<String>.Node<A>` for the type arguments `[A, String]`, `Node<A>` inside of `Chain<T>` itself. */
function describeInnerClass(name: string, typeArgs: readonly JavaType[], outer: readonly OuterClass[]): string {
  const own = typeArgs.slice(0, typeArgs.length - outerParamCount(outer));
  const written = own.length === 0 ? name : `${name}<${own.map(describeType).join(", ")}>`;
  const [next, ...further] = outer;
  if (next === undefined) return written;
  const outerArgs = typeArgs.slice(own.length);
  const keys = outer.flatMap((cls) => cls.typeParams);
  if (outerArgs.every((arg, i) => arg.kind === "class" && arg.typeParam === keys[i])) return written;
  return `${describeInnerClass(next.name, outerArgs, further)}.${written}`;
}

/** The type as learners write it: `ArrayList<String>`, `T`. */
export function describeType(t: JavaType): string {
  if (t.kind === "array") {
    const element = describeType(t.element);
    return allTypesOf(t.element).length > 1 ? `(${element})[]` : `${element}[]`;
  }
  if (t.kind === "wildcard") {
    return t.bound === null ? "?" : `? ${t.isLower ? "super" : "extends"} ${describeType(t.bound)}`;
  }
  if (t.kind !== "class") return typeToString(t);
  if (t.alsoIs !== undefined) return allTypesOf(t).map(describeType).join(" & ");
  if (t.typeParam !== undefined) return typeParamName(t.typeParam);
  const name = simpleClassName(t);
  return t.typeArgs === undefined ? name : describeInnerClass(name, t.typeArgs, t.outer ?? []);
}

/** Whether both types are the same once type arguments are left out (JLS §4.6). */
export function typesEqual(a: JavaType, b: JavaType): boolean {
  if (a.kind === "primitive") return b.kind === "primitive" && a.name === b.name;
  if (a.kind === "class") return b.kind === "class" && a.name === b.name;
  if (a.kind === "array") return b.kind === "array" && typesEqual(a.element, b.element);
  return a.kind === b.kind;
}

/** `?` or `? extends Object`. */
export function isUnbounded(type: JavaType): boolean {
  return type.kind === "wildcard" && (type.bound === null || (!type.isLower && sameType(type.bound, TYPE_OBJECT)));
}

/** Whether both types are the same, type arguments included. */
export function sameType(a: JavaType, b: JavaType): boolean {
  if (a.kind === "array") return b.kind === "array" && sameType(a.element, b.element);
  if (a.kind === "wildcard") {
    if (b.kind !== "wildcard") return false;
    if (a.fixed !== undefined || b.fixed !== undefined) return a.fixed === b.fixed;
    // `? extends Object` says as little as `?`.
    if (isUnbounded(a) || isUnbounded(b)) return isUnbounded(a) && isUnbounded(b);
    if (a.bound === null || b.bound === null) return false;
    return a.isLower === b.isLower && sameType(a.bound, b.bound);
  }
  if (a.kind !== "class" || b.kind !== "class") return typesEqual(a, b);
  if (a.typeParam !== b.typeParam) return false;
  if (a.typeParam !== undefined) return true;
  return typesEqual(a, b) && areSameTypes(a.typeArgs, b.typeArgs) && areSameTypes(a.alsoIs, b.alsoIs);
}

export function areSameTypes(a: readonly JavaType[] = [], b: readonly JavaType[] = []): boolean {
  return a.length === b.length && a.every((type, i) => sameType(type, b[i]!));
}

/** What the rules for types need to know about the classes of the program. */
export interface TypeRelations {
  /** Whether the class `sub` is `sup` or inherits from it. */
  isSubclass(sub: string, sup: string): boolean;
  /** `type` as its superclass or interface `name`, e.g. `Comparable<String>` for `String`; `null` if unrelated. */
  asSuper(type: ClassType, name: string): ClassType | null;
  /** What stands behind `extends` of a type parameter. */
  boundOf(typeParam: string): JavaType;
}

/** The types a value fits into without a cast (JLS §5.1.2). */
const WIDER_TYPES: Readonly<Record<PrimitiveName, readonly PrimitiveName[]>> = {
  byte: ["short", "int", "long", "double"],
  short: ["int", "long", "double"],
  char: ["int", "long", "double"],
  int: ["long", "double"],
  long: ["double"],
  double: [],
  boolean: [],
};

/** What can be read from something of this type argument: `A` for `? extends A`, `Object` for `?`. */
export function upperBound(arg: JavaType): JavaType {
  if (arg.kind !== "wildcard") return arg;
  return arg.limit?.() ?? (arg.bound === null || arg.isLower ? TYPE_OBJECT : arg.bound);
}

/** Whether the type depends on what a `?` stands for, as the `ArrayList<T>` of a `Box<?>` does. */
function mentionsUnknown(type: JavaType): boolean {
  if (type.kind === "array") return mentionsUnknown(type.element);
  if (type.kind === "wildcard") {
    return type.origin !== undefined || type.of !== undefined || (type.bound !== null && mentionsUnknown(type.bound));
  }
  return type.kind === "class" && [...(type.typeArgs ?? []), ...(type.alsoIs ?? [])].some(mentionsUnknown);
}

/**
 * The type of `x` in `var x = value`: nobody can name what a `?` stands for, so the list of a `NumBox<?>` becomes
 * an `ArrayList<? extends Number>`, which takes other lists of numbers, too (JLS §4.10.5, §14.4.1).
 */
export function typeOfVar(type: JavaType): JavaType {
  if (type.kind === "array") return { ...type, element: typeOfVar(type.element) };
  if (type.kind !== "class" || type.limitOf === undefined) return withoutUnknowns(type, []);
  const { limitOf, ...known } = type;
  return withoutUnknowns(known, [limitOf]);
}

/** `open`: the limits the type is already part of, as in `class Tree<T extends ArrayList<T>>`. */
function withoutUnknowns(type: JavaType, open: readonly (() => JavaType)[]): JavaType {
  if (type.kind === "array") {
    const element = withoutUnknowns(type.element, open);
    return element === type.element ? type : { ...type, element };
  }
  if (type.kind !== "class" || !mentionsUnknown(type)) return type;
  if (type.alsoIs !== undefined) {
    const [first, ...alsoIs] = allTypesOf(type).map((t) => withoutUnknowns(t, open));
    return withInterfaces(first as ClassType, alsoIs as ClassType[]);
  }
  const extending = (bound: JavaType): JavaType => ({ kind: "wildcard", bound, isLower: false });
  const typeArgs = type.typeArgs?.map((arg): JavaType => {
    if (!mentionsUnknown(arg)) return arg;
    if (arg.kind !== "wildcard") return extending(withoutUnknowns(arg, open));
    const { limit } = arg;
    if (limit !== undefined && open.includes(limit)) return { kind: "wildcard", bound: null, isLower: false };
    const upper = withoutUnknowns(upperBound(arg), limit === undefined ? open : [...open, limit]);
    if (!sameType(upper, TYPE_OBJECT)) return extending(upper);
    const lower = arg.isLower && arg.bound !== null ? withFixedUnknowns(arg.bound) : null;
    return lower === null || hasFixedType(lower) ? { kind: "wildcard", bound: null, isLower: false } : { kind: "wildcard", bound: lower, isLower: true };
  });
  return { ...type, ...(typeArgs !== undefined ? { typeArgs } : {}) };
}

/**
 * `type` as a place: what goes there has to fit whatever a `?` stands for. That is a `Box<Object>` for the
 * `Box<? super T>` of an `Outer<?>`, but for its `Box<T>` no box is surely the right one (JLS §4.10.5).
 */
export function withFixedUnknowns(type: JavaType): JavaType {
  if (!mentionsUnknown(type)) return type;
  if (type.kind === "wildcard") return type.isLower && type.bound !== null ? withFixedUnknowns(type.bound) : asFixed(type);
  if (type.kind === "array") return { ...type, element: withFixedUnknowns(type.element) };
  if (type.kind !== "class") return type;
  const typeArgs = type.typeArgs?.map((arg): JavaType => {
    if (arg.kind !== "wildcard" || !mentionsUnknown(arg)) return withFixedUnknowns(arg);
    if (arg.origin !== undefined) return asFixed(arg);
    const known = arg.of ?? arg.bound!;
    return { kind: "wildcard", bound: arg.isLower ? withoutUnknowns(upperBound(known), []) : withFixedUnknowns(known), isLower: arg.isLower };
  });
  const alsoIs = type.alsoIs?.map((t) => withFixedUnknowns(t) as ClassType);
  return { ...type, ...(typeArgs !== undefined ? { typeArgs } : {}), ...(alsoIs !== undefined ? { alsoIs } : {}) };
}

function asFixed(type: Wildcard): Wildcard {
  return { ...type, fixed: type.fixed ?? type.origin ?? "?" };
}

/** `Stall<?>` and `Stall<? extends Tier>` are the same for a `class Stall<T extends Tier>` (JLS §4.5.1). */
function isSameTypeArg(a: JavaType, b: JavaType, rel: TypeRelations): boolean {
  if (sameType(a, b)) return true;
  if (a.kind !== "class" || b.kind !== "class" || !typesEqual(a, b) || a.typeParam !== undefined || b.typeParam !== undefined) return false;
  if (a.alsoIs !== undefined || b.alsoIs !== undefined) return false;
  const [aArgs, bArgs] = [a, b].map((type) => rel.asSuper(type, type.name)?.typeArgs);
  return (
    aArgs !== undefined && aArgs.length === bArgs?.length &&
    aArgs.every((arg, i) => {
      const other = bArgs[i]!;
      if (arg.kind !== "wildcard" || other.kind !== "wildcard") return isSameTypeArg(arg, other, rel);
      return containsTypeArg(arg, other, rel) && containsTypeArg(other, arg, rel);
    })
  );
}

/** Whether `ArrayList<source>` is also an `ArrayList<target>` (JLS §4.5.1). */
export function containsTypeArg(target: JavaType, source: JavaType, rel: TypeRelations): boolean {
  if (target.kind === "error" || source.kind === "error") return true;
  if (target.kind !== "wildcard") return isSameTypeArg(target, source, rel);
  if (target.fixed !== undefined) return sameType(target, source);
  if (target.bound === null) return true;
  if (target.isLower) {
    const lower = source.kind !== "wildcard" ? source : source.isLower ? source.bound : null;
    return lower !== null && isSubtypeOf(lower, target.bound, rel);
  }
  return isSubtypeOf(target.bound, upperBound(source), rel);
}

/**
 * Whether every object of type `source` is one of type `target`, too. Other than for a value, a raw
 * `ArrayList` between `<` and `>` does not count as an `ArrayList<String>` (JLS §4.10.2, §5.1.9).
 */
export function isSubtypeOf(target: JavaType, source: JavaType, rel: TypeRelations): boolean {
  if (target.kind === "array" && source.kind === "array" && target.element.kind !== "primitive" && source.element.kind !== "primitive") {
    return isSubtypeOf(target.element, source.element, rel);
  }
  if (target.kind === "class" && target.alsoIs !== undefined) return allTypesOf(target).every((t) => isSubtypeOf(t, source, rel));
  if (target.kind === "class" && target.typeArgs !== undefined && source.kind === "class" && !isOpen(source)) {
    if (rel.asSuper(source, target.name)?.typeArgs === undefined) return false;
  }
  return isAssignableStrict(target, source, rel);
}

function isOpen(type: ClassType): boolean {
  return type.openness !== undefined || type.choices !== undefined;
}

/**
 * Check whether a value of type `source` can be assigned to a slot of type `target`
 * via strict conversion (identity, primitive widening, null conversion, or reference subtyping;
 * NO boxing/unboxing — JLS §15.12.2.2 Phase 1). Raw types fit all type arguments (JLS §5.1.9).
 */
export function isAssignableStrict(target: JavaType, source: JavaType, rel: TypeRelations): boolean {
  if (target.kind === "error" || source.kind === "error") return true;
  // A parameter of type `T` of something like `ArrayList<? extends A>`.
  if (target.kind === "wildcard") {
    return target.isLower && target.bound !== null ? isAssignableStrict(target.bound, source, rel) : source.kind === "null";
  }
  const choices = choicesOf(source);
  if (choices !== undefined) return choices.every((choice) => isAssignableStrict(target, choice, rel));
  if (target.kind === "primitive" && source.kind === "primitive") {
    return target.name === source.name || WIDER_TYPES[source.name].includes(target.name);
  }
  if (source.kind === "null") return isReferenceType(target);
  // `take(nothing(null))`: the call can still give an object of any class.
  if (source.kind === "class" && source.openness === "unknown" && source.typeArgs === undefined) return isReferenceType(target);
  if (target.kind === "class") {
    if (target.alsoIs !== undefined) return allTypesOf(target).every((t) => isAssignableStrict(t, source, rel));
    if (target.typeParam !== undefined) {
      if (source.kind !== "class" || source.typeParam === undefined) return false;
      return (
        source.typeParam === target.typeParam || isAssignableStrict(target, rel.boundOf(source.typeParam), rel)
      );
    }
    if (target.name === "Object") return source.kind === "class" || source.kind === "array";
    if (source.kind !== "class") return false;
    const seen = rel.asSuper(source, target.name);
    if (seen === null) return false;
    if (source.openness === "unknown" || target.typeArgs === undefined || seen.typeArgs === undefined) return true;
    if (source.openness === "adjustable") {
      // `listOf(1)` can also become an `ArrayList<Number>`, but no `ArrayList<String>`.
      return target.typeArgs.every((arg, i) => {
        const own = seen.typeArgs![i];
        if (own === undefined || arg.kind === "wildcard" || (own.kind === "class" && own.typeArgs !== undefined)) return true;
        return isAssignableStrict(arg, own, rel);
      });
    }
    return target.typeArgs.every((arg, i) => containsTypeArg(arg, seen.typeArgs![i] ?? arg, rel));
  }
  if (target.kind === "array" && source.kind === "array") {
    if (target.element.kind === "primitive" || source.element.kind === "primitive") {
      return typesEqual(target.element, source.element);
    }
    if (source.openness === "unknown") return true;
    return isAssignableStrict(target.element, source.element, rel);
  }
  return target.kind === source.kind;
}

/**
 * Check whether a value of type `source` can be assigned to a slot of type `target`
 * via identity, primitive widening, boxing/unboxing, null conversion, or reference subtyping (JLS §5.2).
 */
export function isAssignable(target: JavaType, source: JavaType, rel: TypeRelations): boolean {
  if (isAssignableStrict(target, source, rel)) return true;
  if (target.kind === "wildcard") return target.isLower && target.bound !== null && isAssignable(target.bound, source, rel);
  const choices = choicesOf(source);
  if (choices !== undefined) return choices.every((choice) => isAssignable(target, choice, rel));
  if (source.kind === "primitive") return isReferenceType(target) && isAssignableStrict(target, boxedType(source), rel);
  if (target.kind !== "primitive" || source.kind !== "class") return false;
  if (source.openness === "unknown" && source.typeArgs === undefined) return true;
  return isWrapperType(source) && isAssignableStrict(target, unboxedType(source), rel);
}

/** No object can be of both types because the type arguments differ (JLS §4.5.1). */
function areDistinct(
  a: JavaType,
  b: JavaType,
  rel: TypeRelations,
  isPossible: (target: JavaType, source: JavaType) => boolean,
): boolean {
  if (a.kind === "error" || b.kind === "error") return false;
  if (b.kind === "wildcard" && a.kind !== "wildcard") return areDistinct(b, a, rel, isPossible);
  // What a type parameter stands for is not known here, only what it `extends`.
  const canBelong = (sub: JavaType, sup: JavaType): boolean =>
    isTypeParam(sub) || isTypeParam(sup) ? isPossible(sup, sub) : couldBeSubtype(sup, sub, rel, isPossible);
  if (a.kind === "wildcard") {
    const other = b.kind === "wildcard" ? b.bound : b;
    if (a.bound === null || other === null) return false;
    if (b.kind !== "wildcard") return a.isLower ? !canBelong(a.bound, b) : !canBelong(b, a.bound);
    if (a.isLower !== b.isLower) return a.isLower ? !canBelong(a.bound, other) : !canBelong(other, a.bound);
    return !a.isLower && !isPossible(a.bound, other) && !isPossible(other, a.bound);
  }
  if (isTypeParam(a) && isTypeParam(b)) return false;
  if (isTypeParam(a) || isTypeParam(b)) {
    const [one, two] = [a, b].map((type) => withoutTypeParams(type, rel));
    const isBelow = (sub: JavaType, sup: JavaType): boolean => isAssignableStrict(erasedType(sup), erasedType(sub), rel);
    return !(isTypeParam(a) && isBelow(two!, one!)) && !(isTypeParam(b) && isBelow(one!, two!));
  }
  return !couldBeSame(a, b, rel, isPossible);
}

function isTypeParam(type: JavaType): boolean {
  return type.kind === "class" && type.typeParam !== undefined;
}

/** Whether both can be the same type once it is known what stands for type parameters and for the `?` of the cast. */
function couldBeSame(a: JavaType, b: JavaType, rel: TypeRelations, isPossible: (target: JavaType, source: JavaType) => boolean): boolean {
  if (isSameTypeArg(a, b, rel) || isTypeParam(a) || isTypeParam(b)) return true;
  const [isUnknown, isOtherUnknown] = [a, b].map((type) => type.kind === "wildcard" && type.origin !== undefined);
  if (isUnknown || isOtherUnknown) return (isUnknown === isOtherUnknown || (a.kind === "wildcard") !== (b.kind === "wildcard")) && !areDistinct(a, b, rel, isPossible);
  if (a.kind === "array" && b.kind === "array") return couldBeSame(a.element, b.element, rel, isPossible);
  if (a.kind !== "class" || b.kind !== "class" || a.name !== b.name || a.typeArgs?.length !== b.typeArgs?.length) return false;
  return a.typeArgs !== undefined && a.typeArgs.every((arg, i) => couldBeSame(arg, b.typeArgs![i]!, rel, isPossible));
}

function couldBeSubtype(target: JavaType, source: JavaType, rel: TypeRelations, isPossible: (target: JavaType, source: JavaType) => boolean): boolean {
  if (isSubtypeOf(target, source, rel)) return true;
  if (target.kind !== "class" || source.kind !== "class") return couldBeSame(target, source, rel, isPossible);
  const seen = rel.asSuper(source, target.name);
  return seen !== null && couldBeSame(target, seen, rel, isPossible);
}

/** The class a cast to this type checks at run time (JLS §4.6). */
export function erasedType(t: JavaType): JavaType {
  if (t.kind === "array") {
    const element = erasedType(t.element);
    return element === t.element ? t : makeArrayType(element);
  }
  if (t.kind === "class" && t.isMixture === true) return TYPE_OBJECT;
  if (t.kind !== "class" || (t.typeArgs === undefined && isClassItself(t))) return settledType(t);
  return makeClassType(t.name);
}

/** What a type parameter `extends`, for all other types the type itself. */
function withoutTypeParams(type: JavaType, rel: TypeRelations): JavaType {
  return type.kind === "class" && type.typeParam !== undefined ? withoutTypeParams(rel.boundOf(type.typeParam), rel) : type;
}

/** `Lists<?>` is a `Box<ArrayList<X>>` of one certain unknown type `X`, not a `Box<ArrayList<?>>` (JLS §5.1.10). */
function withUnknownArgs(type: JavaType): JavaType {
  if (type.kind !== "class" || type.typeArgs?.some((arg) => arg.kind === "wildcard") !== true) return type;
  const typeArgs = type.typeArgs.map((arg, i) => (arg.kind === "wildcard" ? { ...arg, origin: arg.origin ?? `${type.name}.${i}` } : arg));
  return { ...type, typeArgs };
}

/**
 * Check whether an explicit cast `(target) source` is valid in Java (JLS §5.5).
 */
export function canCast(
  target: JavaType,
  source: JavaType,
  rel: TypeRelations,
  isInterface?: (className: string) => boolean,
  isFinalClass?: (className: string) => boolean,
): boolean {
  if (target.kind === "error" || source.kind === "error") return true;
  if (isNumericType(target) && isNumericType(source)) return true;
  if (isAssignable(target, source, rel)) return true;
  if (source.kind === "primitive" || source.kind === "null" || source.kind === "void") return false;
  const [targets, sources] = [allTypesOf(target), allTypesOf(source)];
  if (targets.length > 1 || sources.length > 1) {
    return targets.every((t) => sources.every((s) => canCast(t, s, rel, isInterface, isFinalClass)));
  }
  if (target.kind === "primitive") {
    // `(int) object` checks for an `Integer` and takes its value. Of a `T` it depends on what `T` extends.
    const from = withoutTypeParams(source, rel);
    // Something is a `Comparable<?>`, but nobody knows of what; as the limit of a `T` it takes them all (JLS §5.1.10).
    const isCaptured =
      from === source && from.kind === "class" && from.isMixture !== true && from.typeArgs?.some((arg) => arg.kind === "wildcard") === true;
    return !isWrapperType(from) && !isCaptured && isAssignableStrict(from, WRAPPER_TYPES[target.name], rel);
  }
  const to = erasedType(target);
  const from = erasedType(source);
  if (to.kind === "array" && from.kind === "array") {
    if (to.element.kind === "primitive" || from.element.kind === "primitive") return typesEqual(to, from);
    return canCast((target as typeof to).element, (source as typeof from).element, rel, isInterface, isFinalClass);
  }
  if (target.kind === "class" && source.kind === "class") {
    const [ownTarget, ownSource] = [target, source].map((type) => withUnknownArgs(withoutTypeParams(type, rel))) as [JavaType, JavaType];
    if (ownTarget.kind === "class" && ownSource.kind === "class") {
      const seen = rel.asSuper(ownSource, ownTarget.name) ?? ownTarget;
      const wanted = seen === ownTarget ? (rel.asSuper(ownTarget, ownSource.name) ?? ownTarget) : ownTarget;
      const other = seen === ownTarget ? ownSource : seen;
      const isPossible = (a: JavaType, b: JavaType): boolean => canCast(a, b, rel, isInterface, isFinalClass);
      const isDistinct = (arg: JavaType, i: number): boolean =>
        other.typeArgs?.[i] !== undefined && areDistinct(arg, other.typeArgs[i], rel, isPossible);
      if (wanted.name === other.name && wanted.typeArgs?.some(isDistinct) === true) return false;
    }
    if (rel.isSubclass(target.name, source.name) || rel.isSubclass(source.name, target.name)) return true;
    // JLS §5.5.1: Narrowing reference conversion between interfaces and non-final classes
    if (isInterface?.(target.name) === true && isFinalClass?.(source.name) !== true) return true;
    return isInterface?.(source.name) === true && isFinalClass?.(target.name) !== true;
  }
  return isAssignableStrict(to, from, rel) || isAssignableStrict(from, to, rel);
}

/** Unary numeric promotion (JLS §5.6.1): `byte`, `short` and `char` become `int`; wrappers give their value. */
export function unaryNumericPromotion(t: JavaType): JavaType {
  if (t.kind === "error") return TYPE_ERROR;
  const value = settledType(unboxedType(t));
  return value.kind === "primitive" && WIDER_TYPES[value.name].includes("int") ? TYPE_INT : value;
}

/** Binary numeric promotion (JLS §5.6.2). */
export function binaryNumericPromotion(a: JavaType, b: JavaType): JavaType {
  if (a.kind === "error" || b.kind === "error") return TYPE_ERROR;
  const values = [unboxedType(a), unboxedType(b)];
  const isAny = (name: PrimitiveName): boolean => values.some((t) => t.kind === "primitive" && t.name === name);
  return isAny("double") ? TYPE_DOUBLE : isAny("long") ? TYPE_LONG : TYPE_INT;
}

/**
 * JLS §15.12.2.5 pairwise specificity: returns `true` iff every parameter type
 * of `moreSpecific` is a subtype (or narrower primitive type) of the corresponding parameter type of `lessSpecific`.
 */
export function isParamsMoreSpecific(
  moreSpecific: readonly JavaType[],
  lessSpecific: readonly JavaType[],
  rel: TypeRelations,
): boolean {
  return (
    moreSpecific.length === lessSpecific.length &&
    moreSpecific.every((type, i) => isSubtypeOf(lessSpecific[i]!, type, rel))
  );
}
