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

/**
 * What stands for one `?` while an expression is checked (JLS §5.1.10). Nobody knows which type it
 * is, so only values that come from the same object fit into a place of this type.
 */
export interface Capture {
  readonly id: number;
  /** Everything known about its values: `A` for `? extends A`. */
  readonly upper: JavaType;
  /** `A` for `? super A`: objects of `A` fit in any case. */
  readonly lower: JavaType | null;
  readonly wildcard: JavaType;
}

export type Openness = "adjustable" | "unknown" | "limited";

export interface ClassType {
  readonly kind: "class";
  /**
   * Of a type parameter: the class its values are treated as, `Object` without `extends`. The
   * wrapper classes and `Number` have their full name here: `Long` alone is a class of the program.
   */
  readonly name: string;
  /** Missing for classes without type parameters and for raw types. */
  readonly typeArgs?: readonly JavaType[];
  /** `key` of the type parameter this type is. */
  readonly typeParam?: string;
  /** Only the wrapper classes of Java have it, not an own class of the same name. */
  readonly wraps?: PrimitiveName;
  /**
   * Only while an expression is checked: its place still decides about the type arguments.
   * "unknown": nothing else says anything about them, as in `new Name<>()`. "limited": they can
   * become subclasses, as in `Comparator.comparing(Person::name)`, which could compare pupils as well.
   * `call` says it for each of them.
   */
  readonly openness?: Openness;
  /** Only next to `openness`: more about the call this type comes from. */
  readonly call?: OpenCallType;
  /** Only while an expression is checked: the types of `a` and `b` in `c ? a : b`, of which each goes to the place itself. */
  readonly choices?: readonly JavaType[];
  /** What a number and a text have in common: at run time Java treats it as another interface than `Comparable`. */
  readonly isMixture?: boolean;
  /** The values can be used like all others of this class, but the exact type is unknown. */
  readonly captured?: Capture;
  /** Only while an expression is checked: see `CallResult`. */
  readonly result?: CallResult;
}

/** Where the type of a call comes from that finds its types by its arguments (see `seenBy`). */
export interface CallResult {
  /** For a result `T`: the types `T` was found from. */
  readonly values: readonly JavaType[];
  /** Whether other types it was found from are inside of it: `ArrayList<T> sameList(ArrayList<T> list)`. */
  readonly isInferred: boolean;
}

export interface OpenCallType {
  /** The type as the method declares it, `Function<T, T>` for `Function.identity()`. */
  readonly declared: ClassType;
  /**
   * The type without a place that says more, if Java then gives a type argument no name:
   * `Comparator<? extends Comparable>` for `Comparator.naturalOrder()` (JLS §18.4).
   */
  readonly alone: ClassType | null;
  /** The `?` in `alone` stands for a type without a name, not for what several values have in common. */
  readonly isUnnamed?: boolean;
  /** How far the place can still change the type parameters in `declared`, by their `key`. */
  readonly openness: ReadonlyMap<string, Openness>;
  /** Those of them that only the result of a lambda expression without types says something about. */
  readonly vague: ReadonlySet<string>;
  /** Whether the call can also give a `target`. Missing only while the call itself is checked. */
  readonly fits?: (target: JavaType) => boolean;
  /**
   * Next to `typeFor`: whether it still fits a `target` when all its lambda expressions and method
   * references are looked at, which Java does not do yet when it chooses between methods.
   */
  readonly gives?: (target: JavaType) => boolean;
  /** Only if a lambda expression or method reference in it still waits for its types: the type in a place of type `target`. */
  readonly typeFor?: (target: JavaType) => JavaType | null;
}

/**
 * Only while an expression is checked: a lambda expression or method reference. The interface it
 * becomes an object of follows from its place (JLS §15.13.2, §15.27.3).
 */
export interface FunctionType {
  readonly kind: "function";
  readonly isLambda: boolean;
  /**
   * What the code itself says about its parameters: the types a lambda expression names, or what
   * the only method with this name takes. `null` if they follow from the place.
   */
  readonly paramTypes: readonly JavaType[] | null;
  /** Whether it can become an object of this interface, as far as that is known yet (JLS §15.12.2.1). */
  suits(target: JavaType): boolean;
  /** Types of the values it gives for parameters of these types. */
  resultsFor(params: readonly JavaType[]): readonly JavaType[];
}

export type JavaType =
  | PrimitiveType
  | { readonly kind: "void" }
  | { readonly kind: "null" }
  | ClassType
  /**
   * Only as a type argument: `?`, `? extends Bound` or `? super Bound`. `isQuestion`: only in the
   * place an inner call is asked for its type with, for a type argument to be found.
   */
  | { readonly kind: "wildcard"; readonly bound: JavaType | null; readonly isLower: boolean; readonly isQuestion?: true }
  | {
      readonly kind: "array";
      readonly element: JavaType;
      /** See `ClassType`, e.g. `T[] make(T... values)` without values. */
      readonly openness?: "unknown";
      readonly call?: Pick<OpenCallType, "fits">;
      readonly choices?: readonly JavaType[];
      readonly captured?: Capture;
    }
  | FunctionType
  | { readonly kind: "error" };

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
  };
}

/** The types of the values between which `c ? a : b` or `switch` chooses, if they go to its place one by one. */
export function choicesOf(type: JavaType): readonly JavaType[] | undefined {
  return type.kind === "class" || type.kind === "primitive" || type.kind === "array" ? type.choices : undefined;
}

/** A lambda expression or method reference, or `c ? a : b` with one. */
export function isOpenFunction(type: JavaType): boolean {
  return type.kind === "function" || choicesOf(type)?.some(isOpenFunction) === true;
}

export function captureOf(type: JavaType): Capture | undefined {
  return type.kind === "class" || type.kind === "array" ? type.captured : undefined;
}

/** `ArrayList<? extends A>` again for a list whose exact type is unknown, and `A` for its values (JLS §4.10.5). */
export function withoutCaptures(type: JavaType): JavaType {
  const captured = captureOf(type);
  if (captured !== undefined) return withoutCaptures(captured.upper);
  if (type.kind === "array") {
    const element = withoutCaptures(type.element);
    return element === type.element ? type : makeArrayType(element);
  }
  if (type.kind !== "class" || type.typeArgs === undefined) return type;
  const typeArgs = type.typeArgs.map((arg): JavaType => {
    if (arg.kind === "wildcard") {
      const bound = arg.bound === null ? null : withoutCaptures(arg.bound);
      if (bound === arg.bound) return arg;
      if (!arg.isLower) return { ...arg, bound };
      const lower = captureOf(arg.bound!)?.lower ?? null;
      return { kind: "wildcard", bound: lower, isLower: lower !== null };
    }
    const own = captureOf(arg);
    if (own !== undefined) return own.wildcard;
    const known = withoutCaptures(arg);
    return known === arg ? arg : { kind: "wildcard", bound: known, isLower: false };
  });
  return typeArgs.every((arg, i) => arg === type.typeArgs![i]) ? type : { ...type, typeArgs };
}

/**
 * The class of a value without the fact that its exact type is unknown. For the result `T` of a call,
 * Java remembers it: `Box<? extends Integer>` in `of(box.get()).set(5)` works, `of(first(box)).set(5)` does not.
 */
export function usableType(type: JavaType): JavaType {
  if (type.kind !== "class" && type.kind !== "array") return type;
  if (type.choices !== undefined) return { ...type, choices: type.choices.map(usableType) };
  if (type.captured === undefined || (type.kind === "class" && type.result !== undefined)) return type;
  const { captured: _captured, ...usable } = type;
  return usable;
}

/** Whether type argument `i` of an open call is a `?` in any case, as in `ArrayList<? extends T> view(ArrayList<T> list)`. */
export function isDeclaredUnknown({ name, call }: ClassType, i: number): boolean {
  return call?.declared.name === name && call.declared.typeArgs?.[i]?.kind === "wildcard";
}

/** How far the place of `type` can still change its type argument `i` as an object of the class `name`; `null` if not at all. */
export function opennessAt(type: ClassType, name: string, i: number, rel: Pick<TypeRelations, "asSuper">): Openness | null {
  if (type.openness === undefined) return null;
  const declared = type.call === undefined ? undefined : rel.asSuper(type.call.declared, name)?.typeArgs?.[i];
  if (type.call === undefined || declared === undefined) return type.openness;
  if (declared.kind === "wildcard") return null;
  const found = [...type.call.openness].flatMap(([key, openness]) => (mentionsTypeParam(declared, new Set([key])) ? [openness] : []));
  return (["unknown", "limited", "adjustable"] as const).find((openness) => found.includes(openness)) ?? null;
}

/**
 * `type` as a place of type `place` sees it. Every value the result `T` of a call was found from has
 * to fit there on its own. Only if they differ in their type arguments, Java first looks for the type
 * they have in common, with a `?`; but not for a place with a `?` of its own or if one of the types
 * was not known yet (JLS §18.5.2.1).
 */
export function seenBy(place: JavaType, type: JavaType): JavaType {
  if (type.kind !== "class" || type.result === undefined || type.choices !== undefined || type.result.values.length === 0) return type;
  const { result, ...settled } = type;
  // `long n = pick(1, 2L)`: the common type is what Java would have to unbox.
  if (place.kind === "primitive") return settled;
  const isFirst =
    !result.isInferred && place.kind === "class" &&
    (place.typeParam !== undefined ? type.typeArgs !== undefined : place.typeArgs?.every((arg) => arg.kind !== "wildcard") === true);
  return isFirst ? settled : { ...settled, choices: result.values };
}

/** The type without what is only known about it as the result of a call. */
export function withoutResult(type: JavaType): JavaType {
  if (type.kind !== "class" || type.result === undefined) return type;
  const { result: _result, ...known } = type;
  return known;
}

/** The type without what only matters while its expression is checked. */
export function settledType(type: JavaType): JavaType {
  if (type.kind === "primitive") return type.choices === undefined ? type : PRIMITIVE_TYPES[type.name];
  if (type.kind !== "class" && type.kind !== "array") return type;
  if (type.kind === "class" && type.result !== undefined) return settledType(withoutResult(type));
  if (type.openness === undefined && type.choices === undefined) return type;
  const { openness: _openness, choices: _choices, call: _call, ...settled } = type;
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
      if (bound.isLower === type.isLower) return bound;
      // `forEach(Consumer<? super T>)` of an `ArrayList<? extends Shape>` takes what can handle every `Shape`.
      return { ...type, bound: type.isLower ? upperBound(bound) : null };
    }
    return { ...type, bound };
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
        (type.typeArgs ?? []).some((arg) => mentionsTypeParam(arg, keys))
      );
    default:
      return false;
  }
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
    case "function":
      return t.isLambda ? "Lambda-Ausdruck" : "Methodenverweis";
    case "error":
      return "<error>";
  }
}

/** The name of the type parameter with this `key`. A `'` behind it only tells two of the same method apart. */
export function typeParamName(key: string): string {
  return key.slice(key.lastIndexOf(".") + 1).replaceAll("'", "");
}

/** The type as learners write it: `ArrayList<String>`, `T`. */
export function describeType(t: JavaType): string {
  if (t.kind === "array") return `${describeType(t.element)}[]`;
  if (t.kind === "wildcard") {
    return t.bound === null ? "?" : `? ${t.isLower ? "super" : "extends"} ${describeType(t.bound)}`;
  }
  if (t.kind !== "class") return typeToString(t);
  if (t.typeParam !== undefined) return typeParamName(t.typeParam);
  const name = simpleClassName(t);
  return t.typeArgs === undefined ? name : `${name}<${t.typeArgs.map(describePlace).join(", ")}>`;
}

/** What a place for values is called: `? extends A` if nobody knows which class exactly belongs there. */
export function describePlace(t: JavaType): string {
  return describeType(captureOf(t)?.wildcard ?? t);
}

/** Whether both types are the same once type arguments are left out (JLS §4.6). */
export function typesEqual(a: JavaType, b: JavaType): boolean {
  if (a.kind === "primitive") return b.kind === "primitive" && a.name === b.name;
  if (a.kind === "class") return b.kind === "class" && a.name === b.name;
  if (a.kind === "array") return b.kind === "array" && typesEqual(a.element, b.element);
  return a.kind === b.kind;
}

/** Whether both types are the same, type arguments included. */
export function sameType(a: JavaType, b: JavaType): boolean {
  if (captureOf(a) !== undefined || captureOf(b) !== undefined) return captureOf(a)?.id === captureOf(b)?.id;
  if (a.kind === "array") return b.kind === "array" && sameType(a.element, b.element);
  if (a.kind === "wildcard") {
    if (b.kind !== "wildcard") return false;
    if (a.bound === null || b.bound === null) return a.bound === b.bound;
    return a.isLower === b.isLower && sameType(a.bound, b.bound);
  }
  if (a.kind !== "class" || b.kind !== "class") return typesEqual(a, b);
  if (a.typeParam !== b.typeParam) return false;
  if (a.typeParam !== undefined) return true;
  return (
    typesEqual(a, b) &&
    a.typeArgs?.length === b.typeArgs?.length &&
    (a.typeArgs ?? []).every((arg, i) => sameType(arg, b.typeArgs![i]!))
  );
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
  return arg.bound === null || arg.isLower ? TYPE_OBJECT : arg.bound;
}

/** Whether `ArrayList<source>` is also an `ArrayList<target>` (JLS §4.5.1). */
export function containsTypeArg(target: JavaType, source: JavaType, rel: TypeRelations): boolean {
  if (target.kind === "error" || source.kind === "error") return true;
  if (target.kind !== "wildcard") return sameType(target, source);
  if (target.bound === null) return true;
  if (target.isLower) {
    const lower = source.kind !== "wildcard" ? source : source.isLower ? source.bound : null;
    return lower !== null && isAssignableStrict(lower, target.bound, rel);
  }
  return isAssignableStrict(target.bound, upperBound(source), rel);
}

/**
 * Check whether a value of type `source` can be assigned to a slot of type `target`
 * via strict conversion (identity, primitive widening, null conversion, or reference subtyping;
 * NO boxing/unboxing — JLS §15.12.2.2 Phase 1). Raw types fit all type arguments (JLS §5.1.9).
 */
export function isAssignableStrict(target: JavaType, source: JavaType, rel: TypeRelations): boolean {
  if (target.kind === "error" || source.kind === "error") return true;
  if (source.kind === "function") return source.suits(target);
  const choices = choicesOf(seenBy(target, source));
  if (choices !== undefined) return choices.every((choice) => isAssignableStrict(target, choice, rel));
  if (target.kind === "primitive" && source.kind === "primitive") {
    return target.name === source.name || WIDER_TYPES[source.name].includes(target.name);
  }
  if (source.kind === "null") return isReferenceType(target);
  // `take(nothing(null))`: the call can still give an object of any class its bound allows.
  if (source.kind === "class" && source.openness === "unknown" && source.typeArgs === undefined) {
    return isReferenceType(target) && source.call?.fits?.(target) !== false;
  }
  // A parameter of type `T` of something like `ArrayList<? extends A>`.
  const captured = captureOf(target);
  if (captured !== undefined) {
    const own = captureOf(source);
    return (
      own?.id === captured.id ||
      (own !== undefined && isAssignableStrict(target, own.upper, rel)) ||
      (captured.lower !== null && isAssignableStrict(captured.lower, source, rel))
    );
  }
  if (target.kind === "class") {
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
    if (target.typeArgs === undefined || seen.typeArgs === undefined) return true;
    // `listOf(1)` can also become an `ArrayList<Number>`, but no `ArrayList<String>`.
    if (source.call?.fits !== undefined) return source.call.fits(target);
    return target.typeArgs.every((arg, i) => containsTypeArg(arg, seen.typeArgs![i] ?? arg, rel));
  }
  if (target.kind === "array" && source.kind === "array") {
    if (target.element.kind === "primitive" || source.element.kind === "primitive") {
      return typesEqual(target.element, source.element);
    }
    if (source.openness === "unknown") return source.call?.fits?.(target) !== false;
    return isAssignableStrict(target.element, source.element, rel);
  }
  return target.kind === source.kind;
}

/** Whether a method that returns `own` can take the place of one that returns `wanted` (JLS §8.4.5). */
export function canReplaceReturnType(own: JavaType, wanted: JavaType, rel: TypeRelations): boolean {
  if (own.kind === "error" || wanted.kind === "error") return true;
  return isReferenceType(own) && isReferenceType(wanted) ? isAssignableStrict(wanted, own, rel) : typesEqual(own, wanted);
}

/**
 * Check whether a value of type `source` can be assigned to a slot of type `target`
 * via identity, primitive widening, boxing/unboxing, null conversion, or reference subtyping (JLS §5.2).
 */
export function isAssignable(target: JavaType, source: JavaType, rel: TypeRelations): boolean {
  if (isAssignableStrict(target, source, rel)) return true;
  const choices = choicesOf(seenBy(target, source));
  if (choices !== undefined) return choices.every((choice) => isAssignable(target, choice, rel));
  if (source.kind === "primitive") return isReferenceType(target) && isAssignableStrict(target, boxedType(source), rel);
  if (target.kind !== "primitive" || source.kind !== "class") return false;
  if (source.openness === "unknown" && source.typeArgs === undefined) return source.call?.fits?.(target) !== false;
  return isWrapperType(source) && isAssignableStrict(target, unboxedType(source), rel);
}

/** No object can be of both types because the type arguments differ (JLS §4.5.1). */
function areDistinct(a: JavaType, b: JavaType, rel: TypeRelations): boolean {
  if (a.kind === "error" || b.kind === "error") return false;
  if (a.kind === "wildcard" || b.kind === "wildcard") return false;
  if (a.kind === "class" && b.kind === "class") {
    if (a.typeParam !== undefined || b.typeParam !== undefined) return false;
    if (!typesEqual(a, b)) return true;
    return (a.typeArgs ?? []).some((arg, i) => b.typeArgs?.[i] !== undefined && areDistinct(arg, b.typeArgs[i], rel));
  }
  return !sameType(a, b);
}

/** The class a cast to this type checks at run time (JLS §4.6). */
export function erasedType(t: JavaType): JavaType {
  const captured = captureOf(t);
  if (captured !== undefined) return erasedType(captured.upper);
  if (t.kind === "array") {
    const element = erasedType(t.element);
    return element === t.element ? t : makeArrayType(element);
  }
  if (t.kind === "class" && t.isMixture === true) return TYPE_OBJECT;
  if (t.kind !== "class" || (t.typeArgs === undefined && t.typeParam === undefined)) return settledType(t);
  return makeClassType(t.name);
}

/** What a type parameter `extends`, for all other types the type itself. */
function withoutTypeParams(type: JavaType, rel: TypeRelations): JavaType {
  return type.kind === "class" && type.typeParam !== undefined ? withoutTypeParams(rel.boundOf(type.typeParam), rel) : type;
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
  const [known, knownSource] = [withoutCaptures(target), withoutCaptures(source)];
  if (known !== target || knownSource !== source) return canCast(known, knownSource, rel, isInterface, isFinalClass);
  if (target.kind === "error" || source.kind === "error") return true;
  if (isNumericType(target) && isNumericType(source)) return true;
  if (isAssignable(target, source, rel)) return true;
  if (source.kind !== "class" && source.kind !== "array") return false;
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
    const [ownTarget, ownSource] = [withoutTypeParams(target, rel), withoutTypeParams(source, rel)];
    if (ownTarget.kind === "class" && ownSource.kind === "class") {
      const seen = rel.asSuper(ownSource, ownTarget.name) ?? ownTarget;
      const wanted = seen === ownTarget ? (rel.asSuper(ownTarget, ownSource.name) ?? ownTarget) : ownTarget;
      const other = seen === ownTarget ? ownSource : seen;
      if (wanted.name === other.name && areDistinct(wanted, other, rel)) return false;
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
 * of `moreSpecific` is strictly assignable (without boxing) to the corresponding parameter type of `lessSpecific`.
 */
export function isParamsMoreSpecific(
  moreSpecific: readonly JavaType[],
  lessSpecific: readonly JavaType[],
  rel: TypeRelations,
): boolean {
  return (
    moreSpecific.length === lessSpecific.length &&
    moreSpecific.every((type, i) => isAssignableStrict(lessSpecific[i]!, type, rel))
  );
}
