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
  isWrapperType,
  makeArrayType,
  makeClassType,
  mentionsTypeParam,
  sameType,
  settledType,
  substituteTypeParams,
  TYPE_NULL,
  TYPE_OBJECT,
  upperBound,
  type ClassType,
  type FunctionType,
  type JavaType,
  type TypeRelations,
} from "./types.js";

/** Relations that also know the names of all superclasses and interfaces, the nearest ones first. */
export interface TypeHierarchy extends TypeRelations {
  superNames(type: JavaType): readonly string[];
  isInterface(name: string): boolean;
  isEnum(name: string): boolean;
  /**
   * What the only method without a body of this interface takes and gives; `null` for all other
   * types. `paramTypes`: types a lambda expression names for its parameters.
   */
  functionOf(type: JavaType, paramTypes?: readonly JavaType[] | null): FunctionShape | null;
}

export interface FunctionShape {
  /** The interface without `?` between its angle brackets. */
  readonly type: ClassType;
  readonly params: readonly JavaType[];
  readonly returnType: JavaType;
}

function isOpenType(type: JavaType): type is Extract<JavaType, { kind: "class" | "array" }> {
  return (type.kind === "class" || type.kind === "array") && type.openness !== undefined;
}

/**
 * The nearest type all `types` fit into. Primitive types count as their wrapper classes. Behind
 * `depth` type arguments it no longer looks for a bound: `Integer` and `String` are both a
 * `Comparable` of something that is a `Comparable` of something ...
 */
export function commonSuperType(types: readonly JavaType[], hierarchy: TypeHierarchy, depth = 2): JavaType {
  // Each of them goes to the place itself.
  if (types.some((t) => t.kind === "function")) return TYPE_OBJECT;
  // Arrays of `make()` do not wait for each other: next to a `String[]` it is an `Object[]`.
  const known = types.filter((t) => t.kind !== "null").map((t) => (t.kind === "array" ? settledType(t) : boxedType(t)));
  const boxed = known.map(settledType);
  const [first] = boxed;
  if (first === undefined) return TYPE_NULL;
  if (boxed.some((t) => t.kind === "error" || t.kind === "void")) return boxed.find((t) => t.kind === "error") ?? TYPE_OBJECT;
  // `new ArrayList<>()` next to an `ArrayList<String>` becomes one as well.
  const byCertainty = [...known.filter((t) => !isOpenType(t)), ...known.filter(isOpenType)];
  const widest = byCertainty.map(settledType).find((candidate) => known.every((t) => isAssignableStrict(candidate, t, hierarchy)));
  if (widest !== undefined) return widest;
  if (boxed.every((t) => t.kind === "array")) {
    const elements = boxed.map((t) => t.element);
    if (elements.every((e) => e.kind !== "primitive")) return makeArrayType(commonSuperType(elements, hierarchy, depth));
    return TYPE_OBJECT;
  }
  if (!boxed.every((t) => t.kind === "class")) return TYPE_OBJECT;
  const shared = hierarchy
    .superNames(first)
    .filter((name) => name !== "Object" && boxed.every((t) => hierarchy.asSuper(t, name) !== null));
  const name = shared.find((n) => !hierarchy.isInterface(n)) ?? shared[0];
  if (name === undefined) return TYPE_OBJECT;
  // Java names `Serializable` before `Comparable`, which the workshop does not know.
  const isEnum = boxed.map((t) => hierarchy.isEnum(t.name));
  const isMixture =
    name === shared[0] && hierarchy.isInterface(name) &&
    !isEnum.every(Boolean) &&
    boxed.every((t, i) => isEnum[i] || isStringType(t) || isWrapperType(t));
  const mark = (type: JavaType): JavaType => (isMixture ? ({ ...type, isMixture } as JavaType) : type);
  const seen = boxed.map((t) => hierarchy.asSuper(t, name)!);
  const args = seen[0]!.typeArgs;
  if (args === undefined || seen.some((t) => t.typeArgs === undefined)) return mark(makeClassType(name));
  return mark(
    makeClassType(
      name,
      args.map((arg, i) => {
        const all = seen.map((t) => t.typeArgs![i]!);
        if (all.every((other) => sameType(arg, other))) return arg;
        const bound = depth > 0 ? commonSuperType(all.map(upperBound), hierarchy, depth - 1) : TYPE_OBJECT;
        return { kind: "wildcard", bound: sameType(bound, TYPE_OBJECT) ? null : bound, isLower: false };
      }),
    ),
  );
}

export interface InferableParam {
  readonly key: string;
  readonly bound: JavaType;
}

export interface InferredTypes {
  readonly types: ReadonlyMap<string, JavaType>;
  /** How far a place can still change the type arguments of the result, `null` if not at all. */
  readonly openness: NonNullable<ClassType["openness"]> | null;
  /** Type parameters about which nothing at all is known. */
  readonly guessed: ReadonlySet<string>;
  /** Type parameters without a type that has a name: `T extends Comparable<T>` and nothing else is known. */
  readonly unnamed: ReadonlySet<string>;
  /**
   * Keys of the parameters that stand for an unnamed type which is both what `extends` asks for
   * and what the place wants, e.g. a `Number` that is a `Comparable<Integer>` (JLS §4.9).
   */
  readonly intersections?: ReadonlySet<string>;
  /** Keys of the parameters Java finds no type for. */
  readonly unsolved?: ReadonlySet<string>;
}

interface Bounds {
  readonly equal: JavaType[];
  /** Types of the values: the parameter must be able to take them. */
  readonly lower: JavaType[];
  /** Where the value goes to. */
  readonly upper: JavaType[];
  /** What values that are still open have to be: a `Number` for `<T extends Number> T number()`. */
  readonly open: JavaType[];
  /** The parameter stands for an unnamed type that belongs to these classes. */
  readonly unnamed: JavaType[];
}

class Inference {
  private readonly bounds = new Map<string, Bounds>();
  private readonly notUnboxed = new Set<string>();
  private readonly params: readonly InferableParam[];
  private readonly hierarchy: TypeHierarchy;
  /** Lambda expressions and method references whose results still have to be looked at. */
  private readonly functions: { readonly source: FunctionType; readonly shape: FunctionShape }[] = [];
  /** Parameters that a lambda expression or method reference goes to directly. */
  private readonly functionPlaces = new Set<string>();
  /** Parameters of lambda expressions had to get a type although nothing is known about it. */
  private readonly assumed = new Set<string>();
  /** Only what the arguments say by themselves counts, not what follows from the parameter types. */
  private readonly isForChoice: boolean;

  constructor(params: readonly InferableParam[], hierarchy: TypeHierarchy, isForChoice: boolean) {
    this.params = params;
    this.hierarchy = hierarchy;
    this.isForChoice = isForChoice;
    for (const { key } of params) this.bounds.set(key, { equal: [], lower: [], upper: [], open: [], unnamed: [] });
  }

  private boundsOf(type: JavaType): Bounds | undefined {
    return type.kind === "class" && type.typeParam !== undefined ? this.bounds.get(type.typeParam) : undefined;
  }

  /** Notes what follows from `sub` having to fit into `sup`. */
  below(sub: JavaType, sup: JavaType): void {
    const choices = choicesOf(sub);
    if (choices !== undefined) {
      for (const choice of choices) this.below(choice, sup);
      return;
    }
    if (sub.kind === "function") {
      this.addFunction(sub, sup);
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
      else if (sub.kind !== "null" && sub.kind !== "error" && sub.kind !== "void") supBounds.lower.push(sub);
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
    if (sub.kind !== "class" || sup.kind !== "class" || sup.typeArgs === undefined) return;
    if (sub.call !== undefined) this.connect(sub.call, sup);
    if (sub.openness === "unknown") return;
    const seen = this.hierarchy.asSuper(sub, sup.name);
    sup.typeArgs.forEach((arg, i) => {
      const own = seen?.typeArgs?.[i];
      if (own === undefined) return;
      if (sub.openness === "limited") {
        // `nullsFirst(comparing(Person::name))`: it compares nothing but persons.
        const wanted = arg.kind === "wildcard" ? (arg.isLower ? arg.bound : null) : arg;
        if (wanted !== null) this.below(wanted, upperBound(own));
        return;
      }
      // `join(listOf(1), listOf(2.5))`: both lists may still become a `List<Number>`.
      if (sub.openness === "adjustable" && this.boundsOf(arg) !== undefined) this.below(upperBound(own), arg);
      else this.contained(own, arg);
    });
  }

  /** What an inner call says although its types are still open. */
  private connect({ declared, alone }: NonNullable<ClassType["call"]>, sup: ClassType): void {
    const [own, known] = [declared, alone].map((type) => (type === null ? undefined : this.hierarchy.asSuper(type, sup.name)?.typeArgs));
    const paramAt = (i: number): string | undefined => {
      const arg = own?.[i];
      return arg?.kind === "class" ? arg.typeParam : undefined;
    };
    sup.typeArgs?.forEach((arg, i) => {
      const taken = arg.kind !== "wildcard" ? arg : arg.isLower ? arg.bound : null;
      if (taken === null) return;
      const input = this.boundsOf(taken);
      // `nullsFirst(naturalOrder())` compares objects of a class without a name.
      const unnamed = known?.[i];
      if (unnamed?.kind === "wildcard") input?.unnamed.push(upperBound(unnamed));
      // `comparing(Function.identity(), order)`: the inner call gives the same type back that it takes.
      sup.typeArgs!.forEach((given, k) => {
        if (paramAt(i) === undefined || paramAt(i) !== paramAt(k) || given.kind !== "wildcard" || given.isLower || given.bound === null) return;
        input?.upper.push(given.bound);
        this.boundsOf(given.bound)?.lower.push(taken);
      });
    });
  }

  /** The other parameters that take the values of the parameter `key`. */
  private takersOf(key: string, seen = new Set([key])): ReadonlySet<string> {
    for (const place of this.bounds.get(key)!.upper) {
      const next = this.boundsOf(place) === undefined ? undefined : (place as ClassType).typeParam;
      if (next !== undefined && !seen.has(next)) this.takersOf(next, seen.add(next));
    }
    return seen;
  }

  /** `<T extends Comparable<T>>`, also by way of others: `<T extends Comparable<U>, U extends Comparable<T>>`. */
  private isRecursive(key: string, from = key, seen = new Set<string>()): boolean {
    const bound = this.params.find((p) => p.key === from)!.bound;
    return this.params.some((next) => {
      if (seen.has(next.key) || !mentionsTypeParam(bound, new Set([next.key]))) return false;
      return next.key === key || this.isRecursive(key, next.key, seen.add(next.key));
    });
  }

  /** Notes what the types written in a lambda expression, or the only method with this name, say (JLS §18.2.1). */
  private addFunction(source: FunctionType, sup: JavaType): void {
    if (this.boundsOf(sup) !== undefined && !this.isForChoice) this.functionPlaces.add((sup as ClassType).typeParam!);
    const shape = this.hierarchy.functionOf(sup, source.isLambda ? source.paramTypes : null);
    if (shape === null || (source.paramTypes === null && this.isForChoice)) return;
    source.paramTypes?.forEach((type, i) => {
      const param = shape.params[i];
      if (param === undefined) return;
      if (source.isLambda || type.kind === "primitive") this.same(source.isLambda ? type : boxedType(type), param);
      else this.below(param, type);
    });
    // `(String s) -> ...` for a `Function<? super T, R>`: a `T` has to be a `String`.
    if (source.isLambda && sup.kind === "class") {
      sup.typeArgs?.forEach((arg, i) => {
        const own = shape.type.typeArgs?.[i];
        if (own !== undefined && arg.kind === "wildcard" && own !== arg.bound) this.contained(own, arg);
      });
    }
    this.functions.push({ source, shape });
  }

  /**
   * The results of the functions, one after the other. The types of the parameters must be known
   * before; if they depend on the result of another function, that comes first (JLS §18.5.2.2).
   */
  useFunctions(): void {
    const keysIn = (types: readonly JavaType[]): string[] =>
      [...this.bounds.keys()].filter((key) => types.some((type) => mentionsTypeParam(type, new Set([key]))));
    while (this.functions.length > 0) {
      const isReady = ({ shape }: { readonly shape: FunctionShape }): boolean =>
        keysIn(shape.params).every((key) => {
          const { equal, lower } = this.bounds.get(key)!;
          return equal.length + lower.length > 0 || !this.functions.some((o) => o.shape !== shape && keysIn([o.shape.returnType]).includes(key));
        });
      const next = this.functions.splice(Math.max(0, this.functions.findIndex(isReady)), 1)[0]!;
      const inputs = keysIn(next.shape.params);
      const { types, guessed } = this.solve(TYPE_NULL);
      if (next.source.paramTypes === null) {
        for (const key of inputs) {
          this.bounds.get(key)!.equal.push(types.get(key)!);
          if (guessed.has(key)) this.assumed.add(key);
        }
      }
      const params = next.shape.params.map((p) => substituteTypeParams(p, types));
      if (next.shape.returnType.kind === "void") continue;
      for (const result of next.source.resultsFor(params)) this.below(result, next.shape.returnType);
    }
  }

  private contained(own: JavaType, wanted: JavaType): void {
    if (wanted.kind !== "wildcard") {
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

  /** `target`: whether the place of the result is known already. */
  solve(result: JavaType, hasTarget = false): InferredTypes {
    this.useDeclaredBounds();
    const keys = new Set(this.bounds.keys());
    const types = new Map<string, JavaType>();
    const guessed = new Set<string>();
    let openness: InferredTypes["openness"] = null;
    const intersections = new Set<string>();
    const unsolved = new Set(this.notUnboxed);
    const unnamed = new Set<string>();
    for (const { key, bound } of this.params) {
      const { equal, lower, open } = this.bounds.get(key)!;
      const takers = [...this.takersOf(key)];
      const upper = takers.flatMap((k) => this.bounds.get(k)!.upper).filter((t) => !mentionsTypeParam(t, keys));
      const exact = equal.find((t) => !mentionsTypeParam(t, keys));
      if (exact !== undefined) {
        types.set(key, exact);
        if (this.assumed.has(key)) {
          guessed.add(key);
          if (mentionsTypeParam(result, new Set([key]))) openness = "unknown";
        }
      } else if (lower.length > 0) {
        const isResult = result.kind === "class" && result.typeParam === key;
        const common = this.placeFor(lower, upper, keys) ?? commonSuperType(lower, this.hierarchy);
        const place = isResult ? this.otherCommonType(common, lower, upper, keys) : undefined;
        if (place !== undefined && lower.every((l) => isAssignableStrict(bound, l, this.hierarchy))) intersections.add(key);
        types.set(key, place ?? common);
        const isAdjustable = isResult ? lower.some(isOpenType) : mentionsTypeParam(result, new Set([key]));
        const isUnknown = (t: JavaType): boolean => isOpenType(t) && t.openness === "unknown";
        if (isResult && (lower.every(isUnknown) || lower.some((t) => t.kind === "array" && isUnknown(t)))) openness = "unknown";
        else if (isAdjustable) openness ??= "adjustable";
      } else {
        // `larger(number(), number())` with `<T extends Comparable<T>>`: nothing says what `T` compares with.
        if (mentionsTypeParam(bound, new Set([key])) && open.some((t) => !sameType(t, TYPE_OBJECT))) unsolved.add(key);
        // The type would not have a name then, so it cannot be an interface with one method either.
        const isNamed = upper.some((t) => isAssignableStrict(erasedType(bound), t, this.hierarchy));
        if (this.functionPlaces.has(key) && !isNamed && this.isRecursive(key)) unsolved.add(key);
        const places = upper.filter((t) => t.kind !== "primitive" && !mentionsTypeParam(t, keys));
        // `<A, B extends A>`: with nothing known about `B`, it is what `A` turns out to be.
        const isOtherParam = this.boundsOf(bound) !== undefined && places.length === 0;
        const least = mentionsTypeParam(bound, keys) && !isOtherParam ? erasedType(bound) : bound;
        const others = takers.map((k) => this.params.find((p) => p.key === k)!).filter((p) => p.key !== key);
        const isSelfBounded = (p: InferableParam): boolean => mentionsTypeParam(p.bound, new Set([p.key]));
        const classes = [
          ...takers.flatMap((k) => this.bounds.get(k)!.unnamed),
          ...others.filter((p) => !sameType(erasedType(p.bound), TYPE_OBJECT)).map((p) => erasedType(p.bound)),
        ];
        const isOpen = upper.length === 0 && classes.length === 0;
        if (isOpen) guessed.add(key);
        if (upper.length === 0 && (takers.some((k) => this.bounds.get(k)!.unnamed.length > 0) || [{ key, bound }, ...others].some(isSelfBounded))) {
          unnamed.add(key);
        }
        if ((upper.length === 0 || !hasTarget) && mentionsTypeParam(result, new Set([key]))) {
          const isResult = result.kind === "class" && result.typeParam === key;
          openness = isOpen || isResult || openness === "unknown" ? "unknown" : "limited";
        }
        const both = this.narrowest([least, ...classes, ...places]);
        const place = both === undefined ? this.narrowest(places) : undefined;
        if (place !== undefined && this.canMeet(least, place)) intersections.add(key);
        types.set(key, upperBound(both ?? place ?? least));
      }
    }
    // A bound or a value may name other parameters: `<A, B extends A>`.
    for (const _ of this.params) {
      for (const [key, type] of types) types.set(key, substituteTypeParams(type, types));
    }
    return { types, openness, guessed, unnamed, intersections, unsolved };
  }
}

/**
 * The types for `params` that fit the arguments and, if known, the place `target` where the result
 * goes to. Whether they really fit is up to the caller. `isForChoice`: while Java still chooses
 * between methods of the same name, lambda expressions without types do not count (JLS §15.12.2.2).
 */
export function inferTypeArgs(
  params: readonly InferableParam[],
  paramTypes: readonly JavaType[],
  argTypes: readonly JavaType[],
  returnType: JavaType,
  target: JavaType | null,
  hierarchy: TypeHierarchy,
  isForChoice = false,
): InferredTypes {
  const inference = new Inference(params, hierarchy, isForChoice);
  paramTypes.forEach((param, i) => {
    const arg = argTypes[i];
    if (arg !== undefined && arg.kind !== "void") inference.below(arg, param);
  });
  if (target?.kind === "primitive") inference.unboxed(returnType, target);
  else if (target !== null) inference.below(returnType, target);
  inference.useFunctions();
  return inference.solve(returnType, target !== null);
}
