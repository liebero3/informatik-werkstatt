/**
 * Which types stand for the type parameters of a generic method or behind `new Name<>` (JLS §18),
 * and the common type of several values (JLS §4.10.4), for the cases that occur in lessons.
 *
 * Clean-room MIT implementation. Zero external dependencies, zero DOM types,
 * zero `node:*` imports.
 */

import {
  boxedType,
  choicesOf,
  erasedType,
  isAssignableStrict,
  isStringType,
  isSubtypeOf,
  isWrapperType,
  makeArrayType,
  makeClassType,
  mentionsTypeParam,
  outerParamCount,
  sameType,
  settledType,
  substituteTypeParams,
  TYPE_NULL,
  TYPE_OBJECT,
  upperBound,
  withInterfaces,
  type ClassType,
  type JavaType,
  type TypeRelations,
  type Wildcard,
} from "./types.js";

/** Relations that also know the names of all superclasses and interfaces, the nearest ones first. */
export interface TypeHierarchy extends TypeRelations {
  superNames(type: JavaType): readonly string[];
  isInterface(name: string): boolean;
  isEnum(name: string): boolean;
  /** What stands behind `extends` of each type parameter of the class, for objects of this type. */
  limitsOf(type: ClassType): readonly JavaType[];
}

function isOpenType(type: JavaType): type is Extract<JavaType, { kind: "class" | "array" }> {
  return (type.kind === "class" || type.kind === "array") && type.openness !== undefined;
}

/** `type` with the classes around it as in `source`: `Chain<String>.Node` for `Chain<?>.Node` and `Chain<String>.Mark`. */
function withOuterOf(type: JavaType, source: JavaType, hierarchy: TypeHierarchy): JavaType {
  if (type.kind !== "class" || type.outer === undefined || source.kind !== "class") return type;
  const { typeArgs } = hierarchy.asSuper(source, type.name) ?? {};
  if (typeArgs === undefined) return type;
  const ownCount = typeArgs.length - outerParamCount(type.outer);
  return makeClassType(type.name, [...type.typeArgs!.slice(0, ownCount), ...typeArgs.slice(ownCount)], undefined, type.outer);
}

/** Whether the types mean the same class around `name`: not so for `Chain<String>.Node` and `Chain<Integer>.Node`. */
function haveSameOuter(types: readonly JavaType[], name: string, hierarchy: TypeHierarchy): boolean {
  const seen = types.map((t) => (t.kind === "class" ? hierarchy.asSuper(t, name) : null));
  // Next to a raw type the result is raw as well.
  if (seen.some((t) => t?.typeArgs === undefined)) return true;
  const [first, ...others] = seen.map((t) => t!.typeArgs!.slice(t!.typeArgs!.length - outerParamCount(t!.outer)));
  return others.every((args) => args.every((arg, i) => sameType(arg, first![i]!)));
}

/**
 * The nearest type all `types` fit into. Primitive types count as their wrapper classes. Behind
 * `depth` type arguments it no longer looks for a bound: `Integer` and `String` are both a
 * `Comparable` of something that is a `Comparable` of something ... Of `Chain<String>.Node` and
 * `Chain<Integer>.Node` Java takes the first one for `c ? a : b`, but not for the type parameter of a method:
 * that becomes `Object`.
 */
export function commonSuperType(types: readonly JavaType[], hierarchy: TypeHierarchy, depth = 2, place: "value" | "typeParam" = "value"): JavaType {
  // Arrays of `make()` do not wait for each other: next to a `String[]` it is an `Object[]`.
  const known = types.filter((t) => t.kind !== "null").map((t) => (t.kind === "array" ? settledType(t) : boxedType(t)));
  const boxed = known.map(settledType);
  const [first] = boxed;
  if (first === undefined) return TYPE_NULL;
  if (boxed.some((t) => t.kind === "error" || t.kind === "void")) return boxed.find((t) => t.kind === "error") ?? TYPE_OBJECT;
  // `new ArrayList<>()` next to an `ArrayList<String>` becomes one as well.
  const byCertainty = [...known.filter((t) => !isOpenType(t)), ...known.filter(isOpenType)];
  const isUsable = (name: string): boolean => place === "value" || haveSameOuter(boxed, name, hierarchy);
  const fits = place === "value" ? isAssignableStrict : isSubtypeOf;
  const widest = byCertainty
    .map(settledType)
    .find((candidate) => known.every((t) => fits(candidate, t, hierarchy)) && (candidate.kind !== "class" || isUsable(candidate.name)));
  if (widest !== undefined) return withOuterOf(widest, first, hierarchy);
  if (boxed.every((t) => t.kind === "array")) {
    const elements = boxed.map((t) => t.element);
    if (elements.every((e) => e.kind !== "primitive")) return makeArrayType(commonSuperType(elements, hierarchy, depth, place));
    return TYPE_OBJECT;
  }
  if (!boxed.every((t) => t.kind === "class")) return TYPE_OBJECT;
  const shared = hierarchy
    .superNames(first)
    .filter((name) => name !== "Object" && boxed.every((t) => hierarchy.asSuper(t, name) !== null));
  // The nearest class and the nearest interfaces: `Dog` and `Cat` can both be an `Animal` and a `Pet`.
  const nearest = shared.filter((name) => isUsable(name) && !shared.some((o) => o !== name && hierarchy.isSubclass(o, name)));
  const isSharedClass = nearest.some((name) => !hierarchy.isInterface(name));
  // That numbers are `Comparable`, too, is of no use: only with the same class.
  const names = isSharedClass && boxed.every(isWrapperType) ? nearest.slice(0, 1) : nearest;
  const [name, ...alsoIs] = names.map((n) => asShared(boxed, n, hierarchy, depth, place));
  if (name === undefined) return TYPE_OBJECT;
  if (alsoIs.length > 0) return withInterfaces(name, alsoIs);
  // Java names `Serializable` before `Comparable`, which the workshop does not know.
  const isEnum = boxed.map((t) => hierarchy.isEnum(t.name));
  const isMixture =
    hierarchy.isInterface(name.name) &&
    !isEnum.every(Boolean) &&
    boxed.every((t, i) => isEnum[i] || isStringType(t) || isWrapperType(t));
  return isMixture ? { ...name, isMixture } : name;
}

/** Of `Box` and `Box<?>`, the first one counts for `c ? a : b`, but between `<` and `>` it is always the raw one. */
function rawFirst(types: readonly JavaType[], hierarchy: TypeHierarchy): readonly JavaType[] {
  const isRaw = (t: JavaType): boolean => t.kind === "class" && t.typeArgs === undefined && hierarchy.limitsOf(t).length > 0;
  return [...types.filter(isRaw), ...types.filter((t) => !isRaw(t))];
}

/** `types`, which all belong to the class or interface `name`, as the type they have in common. */
function asShared(types: readonly ClassType[], name: string, hierarchy: TypeHierarchy, depth: number, place: "value" | "typeParam"): ClassType {
  const seen = types.map((t) => hierarchy.asSuper(t, name)!);
  const { typeArgs: args, outer } = seen[0]!;
  if (args === undefined || seen.some((t) => t.typeArgs === undefined)) return makeClassType(name);
  const ownCount = args.length - outerParamCount(outer);
  const typeArgs = args.map((arg, i): JavaType => {
    // Of `Chain<String>.Node` and `Chain<Integer>.Node` Java takes the first one.
    if (i >= ownCount) return arg;
    const all = seen.map((t) => t.typeArgs![i]!);
    if (all.every((other) => sameType(arg, other))) return arg;
    const bound = depth > 0 ? commonSuperType(rawFirst(all.map(upperBound), hierarchy), hierarchy, depth - 1, place) : TYPE_OBJECT;
    return { kind: "wildcard", bound: sameType(bound, TYPE_OBJECT) ? null : bound, isLower: false };
  });
  return makeClassType(name, typeArgs, undefined, outer);
}

export interface InferableParam {
  readonly key: string;
  readonly bound: JavaType;
}

export interface InferredTypes {
  readonly types: ReadonlyMap<string, JavaType>;
  /** How far a place can still change the type arguments of the result, `null` if not at all. */
  readonly openness: "adjustable" | "unknown" | null;
  /**
   * Keys of the parameters that stand for an unnamed type which is both what `extends` asks for
   * and what the place wants, e.g. a `Number` that is a `Comparable<Integer>` (JLS §4.9), or the
   * unknown type behind a `?` (JLS §5.1.10).
   */
  readonly intersections?: ReadonlySet<string>;
  /** Keys of the parameters Java finds no type for. */
  readonly unsolved?: ReadonlySet<string>;
}

/** The type parameters a method names behind `throws`. */
export interface ThrownTypeParams {
  readonly keys: readonly string[];
  /** Stands for those nothing else is known about. */
  readonly unchecked: JavaType;
}

interface Bounds {
  readonly equal: JavaType[];
  /** Types of the values: the parameter must be able to take them. */
  readonly lower: JavaType[];
  /** Where the value goes to. */
  readonly upper: JavaType[];
  /** What values that are still open have to be: a `Number` for `<T extends Number> T number()`. */
  readonly open: JavaType[];
}

interface CapturedType {
  readonly type: Wildcard;
  /** What the class of the parameter asks for. */
  readonly limit: JavaType;
  /** How often the argument mentions it. */
  count: number;
}

class Inference {
  private readonly bounds = new Map<string, Bounds>();
  private readonly notUnboxed = new Set<string>();
  /** What the type parameters are that stand for the unknown type of an argument like `ArrayList<?>`. */
  private readonly captured = new Map<string, readonly CapturedType[]>();
  private readonly params: readonly InferableParam[];
  private readonly hierarchy: TypeHierarchy;
  private readonly thrown: ThrownTypeParams | null;

  constructor(params: readonly InferableParam[], hierarchy: TypeHierarchy, thrown: ThrownTypeParams | null) {
    this.params = params;
    this.hierarchy = hierarchy;
    this.thrown = thrown;
    for (const { key } of params) this.bounds.set(key, { equal: [], lower: [], upper: [], open: [] });
  }

  private boundsOf(type: JavaType): Bounds | undefined {
    return type.kind === "class" && type.typeParam !== undefined ? this.bounds.get(type.typeParam) : undefined;
  }

  /** `show(list)` with a `list` of type `ArrayList<?>` for `<T> void show(ArrayList<T> list)` (JLS §5.1.10). */
  capture(arg: JavaType, param: JavaType): void {
    for (const choice of choicesOf(arg) ?? []) this.capture(choice, param);
    if (choicesOf(arg) !== undefined) return;
    if (arg.kind !== "class" || param.kind !== "class") return;
    const seen = this.hierarchy.asSuper(arg, param.name);
    const limits = this.hierarchy.limitsOf(param);
    const found = new Map<string, CapturedType[]>();
    param.typeArgs?.forEach((wanted, i) => {
      const own = seen?.typeArgs?.[i];
      if (own?.kind !== "wildcard" || this.boundsOf(wanted) === undefined || wanted.kind !== "class") return;
      const known = found.get(wanted.typeParam!) ?? [];
      const same = known.find(({ type }) => type.origin !== undefined && type.origin === own.origin);
      if (same !== undefined) same.count++;
      else found.set(wanted.typeParam!, [...known, { type: own, limit: limits[i] ?? TYPE_OBJECT, count: 1 }]);
    });
    for (const [key, types] of found) this.captured.set(key, [...(this.captured.get(key) ?? []), ...types]);
  }

  /** The unknown type of an argument, if nothing else is said about the type parameter and its bound allows it. */
  private capturedType(key: string, bound: JavaType, keys: ReadonlySet<string>): JavaType | undefined {
    const [captured, ...others] = this.captured.get(key) ?? [];
    const { equal, lower } = this.bounds.get(key)!;
    if (captured === undefined || others.length > 0 || equal.length > captured.count) return undefined;
    const { type, limit } = captured;
    // An `ArrayList<? super Integer>` takes every `Integer`.
    if (!lower.every((t) => isAssignableStrict(type, t, this.hierarchy))) return undefined;
    // `<T extends Comparable<T>> void show(Sorted<T> s)` asks for nothing the class does not ask for itself.
    if (mentionsTypeParam(bound, keys)) return isAssignableStrict(bound, limit, this.hierarchy) || this.isLimitOf(type, key, bound) ? type : undefined;
    return isAssignableStrict(bound, upperBound(type), this.hierarchy) ? type : undefined;
  }

  /** Whether the unknown type is a `Comparable` of itself, as `<T extends Comparable<T>>` asks for. */
  private isLimitOf(type: Wildcard, key: string, bound: JavaType): boolean {
    const limit = upperBound(type);
    if (bound.kind !== "class" || limit.kind !== "class" || type.origin === undefined) return false;
    const seen = this.hierarchy.asSuper(limit, bound.name)?.typeArgs;
    return bound.typeArgs?.every((arg, i) => {
      const own = seen?.[i];
      return arg.kind === "class" && arg.typeParam === key && own?.kind === "wildcard" && own.origin === type.origin;
    }) === true;
  }

  /** Notes what follows from `sub` having to fit into `sup`. */
  below(sub: JavaType, sup: JavaType): void {
    const choices = choicesOf(sub);
    if (choices !== undefined) {
      for (const choice of choices) this.below(choice, sup);
      return;
    }
    if (sub.kind === "primitive") {
      this.below(boxedType(sub), sup);
      return;
    }
    const supBounds = this.boundsOf(sup);
    if (supBounds !== undefined) {
      const isAnything = sub.kind === "class" && sub.openness === "unknown" && sub.typeArgs === undefined;
      if (isAnything) supBounds.open.push(settledType(sub));
      else if (sub.kind !== "null" && sub.kind !== "error") supBounds.lower.push(sub);
      return;
    }
    const subBounds = this.boundsOf(sub);
    if (subBounds !== undefined) {
      subBounds.upper.push(sup);
      return;
    }
    if (sub.kind === "array" && sup.kind === "array") {
      this.below(sub.element, sup.element);
      return;
    }
    if (sub.kind !== "class" || sup.kind !== "class" || sup.typeArgs === undefined || sub.openness === "unknown") return;
    const seen = this.hierarchy.asSuper(sub, sup.name);
    sup.typeArgs.forEach((arg, i) => {
      const own = seen?.typeArgs?.[i];
      if (own === undefined) return;
      // `join(listOf(1), listOf(2.5))`: both lists may still become a `List<Number>`.
      if (sub.openness === "adjustable" && own.kind !== "wildcard" && this.boundsOf(arg) !== undefined) this.below(upperBound(own), arg);
      else this.contained(own, arg);
    });
  }

  private contained(own: JavaType, wanted: JavaType): void {
    if (wanted.kind !== "wildcard" || wanted.fixed !== undefined) {
      this.same(own, wanted);
    } else if (wanted.bound !== null) {
      if (!wanted.isLower) this.below(upperBound(own), wanted.bound);
      else if (own.kind !== "wildcard") this.below(wanted.bound, own);
      else if (own.isLower && own.bound !== null) this.below(wanted.bound, own.bound);
    }
  }

  private same(a: JavaType, b: JavaType): void {
    const known = this.boundsOf(b);
    if (known !== undefined) {
      known.equal.push(a);
      return;
    }
    const other = this.boundsOf(a);
    if (other !== undefined) {
      other.equal.push(b);
    } else if (a.kind === "array" && b.kind === "array") {
      this.same(a.element, b.element);
    } else if (a.kind === "class" && b.kind === "class") {
      a.typeArgs?.forEach((arg, i) => {
        if (b.typeArgs?.[i] !== undefined) this.same(arg, b.typeArgs[i]);
      });
    } else if (a.kind === "wildcard" && b.kind === "wildcard" && a.bound !== null && b.bound !== null) {
      this.same(a.bound, b.bound);
    }
  }

  /** `<T, L extends ArrayList<T>>`: the value for `L` also says what `T` is. */
  private useDeclaredBounds(): void {
    const keys = new Set(this.bounds.keys());
    for (const { key, bound } of this.params) {
      const { equal, lower } = this.bounds.get(key)!;
      if (!mentionsTypeParam(bound, keys)) continue;
      for (const known of equal.length > 0 ? [...equal] : [...lower]) this.below(known, bound);
    }
  }

  /** `ArrayList<Object> all = first(listOf(1), 2)`: the inner call still finds its types by the place. */
  private placeFor(lower: readonly JavaType[], upper: readonly JavaType[], keys: ReadonlySet<string>): JavaType | null {
    if (!lower.some(isOpenType)) return null;
    return (
      upper.find(
        (t) =>
          (t.kind === "array" || (t.kind === "class" && t.typeArgs !== undefined)) &&
          !mentionsTypeParam(t, keys) &&
          lower.every((l) => isAssignableStrict(t, l, this.hierarchy)),
      ) ?? null
    );
  }

  /**
   * `Comparable<?> c = pick(1, 2.5)`: to Java the result is all that the values have in common, here a
   * `Number` as well as a `Comparable`. The one the place asks for, if it is not `common` already.
   */
  private otherCommonType(
    common: JavaType,
    lower: readonly JavaType[],
    upper: readonly JavaType[],
    keys: ReadonlySet<string>,
  ): JavaType | undefined {
    return upper.find(
      (t) =>
        t.kind === "class" &&
        !mentionsTypeParam(t, keys) &&
        !isAssignableStrict(t, common, this.hierarchy) &&
        lower.every((l) => isAssignableStrict(t, l, this.hierarchy)),
    );
  }

  /** Unboxes a result nothing else is known about: `boolean b = nothing(null)`. */
  unboxed(result: JavaType, target: JavaType): void {
    // `long n = one()` with `<T extends Integer>`: it gives an `Integer`, whose value then becomes a `long`.
    if (this.params.some(({ key, bound }) => result.kind === "class" && result.typeParam === key && isWrapperType(bound))) return;
    const known = this.boundsOf(result);
    if (known === undefined || known.equal.length > 0 || known.lower.length > 0) return;
    // `int n = same(one())`: Java does not unbox what only another open call says about the type.
    if (known.open.some(isWrapperType)) this.notUnboxed.add(result.kind === "class" ? result.typeParam! : "");
    known.upper.push(boxedType(target));
  }

  private narrowest(types: readonly JavaType[]): JavaType | undefined {
    return types.find((t) => types.every((o) => isAssignableStrict(o, t, this.hierarchy)));
  }

  /** Neither type belongs to the other, but Java allows an object of both, even if one class is `final`. */
  private canMeet(a: JavaType, b: JavaType): boolean {
    if (a.kind !== "class" || b.kind !== "class") return false;
    const { asSuper, isInterface } = this.hierarchy;
    if (asSuper(a, b.name) !== null || asSuper(b, a.name) !== null) return false;
    return isInterface(a.name) || isInterface(b.name);
  }

  solve(result: JavaType): InferredTypes {
    this.useDeclaredBounds();
    const keys = new Set(this.bounds.keys());
    const types = new Map<string, JavaType>();
    let openness: InferredTypes["openness"] = null;
    const intersections = new Set<string>();
    const unsolved = new Set(this.notUnboxed);
    for (const { key, bound } of this.params) {
      const { equal, lower, upper, open } = this.bounds.get(key)!;
      const exact = equal.find((t) => !mentionsTypeParam(t, keys));
      const captured = this.capturedType(key, bound, keys);
      if (captured !== undefined) {
        types.set(key, captured);
        intersections.add(key);
      } else if (exact !== undefined) {
        types.set(key, exact);
      } else if (lower.length > 0) {
        const isResult = result.kind === "class" && result.typeParam === key;
        const common = this.placeFor(lower, upper, keys) ?? commonSuperType(lower, this.hierarchy, 2, "typeParam");
        const fitBound = !mentionsTypeParam(bound, keys) && lower.every((l) => isAssignableStrict(bound, l, this.hierarchy));
        // With nothing but `Object` in common, what the place or `extends` asks for is still true for all values.
        const isResultOrOpen = isResult || sameType(common, TYPE_OBJECT);
        const place = isResultOrOpen ? this.otherCommonType(common, lower, upper, keys) : undefined;
        if (place !== undefined && lower.every((l) => isAssignableStrict(bound, l, this.hierarchy))) intersections.add(key);
        types.set(key, place ?? (fitBound && sameType(common, TYPE_OBJECT) ? bound : common));
        const isAdjustable = isResult ? lower.some(isOpenType) : mentionsTypeParam(result, new Set([key]));
        const isUnknown = (t: JavaType): boolean => isOpenType(t) && t.openness === "unknown";
        if (isResult && (lower.every(isUnknown) || lower.some((t) => t.kind === "array" && isUnknown(t)))) openness = "unknown";
        else if (isAdjustable) openness ??= "adjustable";
      } else {
        // `larger(number(), number())` with `<T extends Comparable<T>>`: nothing says what `T` compares with.
        if (mentionsTypeParam(bound, new Set([key])) && open.some((t) => !sameType(t, TYPE_OBJECT))) unsolved.add(key);
        const places = upper.filter((t) => t.kind !== "primitive" && !mentionsTypeParam(t, keys));
        // `<A, B extends A>`: with nothing known about `B`, it is what `A` turns out to be.
        const isOtherParam = this.boundsOf(bound) !== undefined && places.length === 0;
        const least = mentionsTypeParam(bound, keys) && !isOtherParam ? erasedType(bound) : bound;
        if (upper.length === 0 && mentionsTypeParam(result, new Set([key]))) openness = "unknown";
        const both = this.narrowest([least, ...places]);
        const place = both === undefined ? this.narrowest(places) : undefined;
        if (place !== undefined && this.canMeet(least, place)) intersections.add(key);
        // `<S extends T>` in a `Box<?>`: the unknown type of the box itself always fits.
        if (least.kind === "wildcard" && places.every((t) => isAssignableStrict(t, upperBound(least), this.hierarchy))) {
          intersections.add(key);
        }
        const { keys: thrownKeys = [], unchecked = TYPE_OBJECT } = this.thrown ?? {};
        const isUnchecked =
          thrownKeys.includes(key) && [least, ...places].every((t) => isAssignableStrict(t, unchecked, this.hierarchy));
        types.set(key, isUnchecked ? unchecked : upperBound(both ?? place ?? least));
      }
    }
    // A bound or a value may name other parameters: `<A, B extends A>`.
    for (const _ of this.params) {
      for (const [key, type] of types) types.set(key, substituteTypeParams(type, types));
    }
    return { types, openness, intersections, unsolved };
  }
}

/**
 * The types for `params` that fit the arguments and, if known, the place `target` where the result
 * goes to. Whether they really fit is up to the caller.
 */
export function inferTypeArgs(
  params: readonly InferableParam[],
  paramTypes: readonly JavaType[],
  argTypes: readonly JavaType[],
  returnType: JavaType,
  target: JavaType | null,
  hierarchy: TypeHierarchy,
  thrown: ThrownTypeParams | null = null,
): InferredTypes {
  // `run(new Job<>())`: what the argument is still looking for has to do with the type parameter as well.
  const limits = (arg: JavaType | undefined, param: JavaType, key: string): boolean =>
    arg !== undefined &&
    isOpenType(arg) &&
    mentionsTypeParam(param, new Set([key])) &&
    !isAssignableStrict(thrown!.unchecked, settledType(arg), hierarchy);
  const free = thrown && { ...thrown, keys: thrown.keys.filter((key) => !paramTypes.some((p, i) => limits(argTypes[i], p, key))) };
  const inference = new Inference(params, hierarchy, free);
  paramTypes.forEach((param, i) => {
    const arg = argTypes[i];
    if (arg === undefined || arg.kind === "void") return;
    inference.below(arg, param);
    inference.capture(arg, param);
  });
  if (target?.kind === "primitive") inference.unboxed(returnType, target);
  else if (target !== null) inference.below(returnType, target);
  return inference.solve(returnType);
}
