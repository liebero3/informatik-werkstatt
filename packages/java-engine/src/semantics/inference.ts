/**
 * Which types stand for the type parameters of a generic method or behind `new Name<>` (JLS §18),
 * and the common type of several values (JLS §4.10.4), for the cases that occur in lessons.
 *
 * Clean-room MIT implementation. Zero external dependencies, zero DOM types,
 * zero `node:*` imports.
 */

import {
  boxedType,
  captureOf,
  choicesOf,
  erasedType,
  isAssignableStrict,
  isOpenFunction,
  isStringType,
  isSubtypeOf,
  isWrapperType,
  makeArrayType,
  makeClassType,
  mentionsTypeParam,
  opennessAt,
  outerParamCount,
  sameType,
  settledType,
  substituteTypeParams,
  TYPE_NULL,
  TYPE_OBJECT,
  upperBound,
  seenBy,
  withInterfaces,
  withoutCaptures,
  withoutResult,
  type ClassType,
  type FunctionType,
  type JavaType,
  type OpenCallType,
  type Openness,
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
  // Each of them goes to the place itself.
  if (types.some((t) => t.kind === "function")) return TYPE_OBJECT;
  // Arrays of `make()` do not wait for each other: next to a `String[]` it is an `Object[]`.
  const known = types.filter((t) => t.kind !== "null").map((t) => (t.kind === "array" ? settledType(t) : boxedType(t)));
  // Nothing waits for the others: `new ArrayList<>()` next to an `ArrayList<String>` is an `ArrayList<Object>`.
  const boxed = known.map((t) => settledType((t.kind === "class" ? t.call?.alone : null) ?? t));
  const [first] = boxed;
  if (first === undefined) return TYPE_NULL;
  if (boxed.some((t) => t.kind === "error" || t.kind === "void")) return boxed.find((t) => t.kind === "error") ?? TYPE_OBJECT;
  const isUsable = (name: string): boolean => place === "value" || haveSameOuter(boxed, name, hierarchy);
  const fits = place === "value" ? isAssignableStrict : isSubtypeOf;
  const widest = boxed.find((t) => boxed.every((o) => fits(t, o, hierarchy)) && (t.kind !== "class" || isUsable(t.name)));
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
    boxed.every((t, i) => isEnum[i] || t.isMixture === true || isStringType(t) || isWrapperType(t));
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
  readonly openness: Openness | null;
  /** The same for each type parameter in the result that is still open. */
  readonly openParams: ReadonlyMap<string, Openness>;
  /** Type parameters that only the result of a lambda expression without types says something about. */
  readonly vague: ReadonlySet<string>;
  /** Type parameters about which nothing at all is known. */
  readonly guessed: ReadonlySet<string>;
  /** Only for a result `T` whose values come from calls that the place still changes: see `ClassType.call`. */
  readonly call?: OpenCallType | null;
  /** Types that are partly guessed, with a `?` there. */
  readonly partlyGuessed?: ReadonlyMap<string, JavaType>;
  /** Only if the place asks for another type than the arguments and an object can have both: the types the arguments ask for. */
  readonly forArguments?: ReadonlyMap<string, JavaType>;
  /** Keys of the parameters with such an object. */
  readonly mixed?: ReadonlySet<string>;
  /** Only for a result `T`: the types `T` was found from, if they are settled. */
  readonly values?: readonly JavaType[];
  /** Type parameters without a type that has a name: `T extends Comparable<T>` and nothing else is known. */
  readonly unnamed: ReadonlySet<string>;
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
  /** The parameter stands for an unnamed type that belongs to these classes. */
  readonly unnamed: JavaType[];
}

interface OpenFunction {
  readonly shape: FunctionShape;
  /** The code does not name the types of its parameters, so they have to be known before. */
  readonly needsTypes: boolean;
  /** Types of the results if the type parameters have these types. */
  resultsFor(types: ReadonlyMap<string, JavaType>): readonly JavaType[];
}

/**
 * `result` of a lambda expression: every value the result of a call in it was found from goes to the
 * place on its own. `isLate`: the code does not name its parameters' types, so Java finds the other
 * types of a call before it knows this one.
 */
function lateResult(result: JavaType, isLate: boolean): JavaType {
  if ((result.kind !== "class" && result.kind !== "array") || result.openness !== undefined) return result;
  if (result.choices !== undefined) return { ...result, choices: result.choices.map((choice) => lateResult(choice, isLate)) };
  if (!isLate && result.result === undefined) return result;
  return { ...result, result: { values: result.result?.values ?? [], isInferred: true } };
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
  /** Lambda expressions and method references whose results still have to be looked at. */
  private readonly functions: OpenFunction[] = [];
  /** Values of `c ? a : b` with such code in them that go to the place of a type parameter directly. */
  private readonly waiting: { readonly choices: readonly JavaType[]; readonly place: JavaType }[] = [];
  /** Parameters that a lambda expression or method reference goes to directly. */
  private readonly functionPlaces = new Set<string>();
  /** Parameters of lambda expressions had to get a type although nothing is known about it. */
  private readonly assumed = new Set<string>();
  /** Parameters that got their type only because a lambda expression needed it; the place can still ask for another one. */
  private readonly chosen = new Set<string>();
  /** Parameters that only the result of a lambda expression without types says something about. */
  private readonly vague = new Set<string>();
  /** Parameters that a lambda expression says something about whose own parameters had to be guessed. */
  private readonly unsure = new Set<string>();
  /** Parameters whose values come from an inner call that cannot say yet what it gives, or gives back what it takes. */
  private readonly unclear = new Set<string>();
  /** Parameters that have to be the same as a type that has no name. Without a value for them, Java finds no type. */
  private readonly sameAsUnnamed = new Set<string>();
  /** Parameters that would have to be the same as a `?`, which is no type. */
  private readonly sameAsQuestion = new Set<string>();
  /** Only what the arguments say by themselves counts, not what follows from the parameter types. */
  private readonly isForChoice: boolean;
  private readonly thrown: ThrownTypeParams | null;

  constructor(
    params: readonly InferableParam[],
    hierarchy: TypeHierarchy,
    thrown: ThrownTypeParams | null,
    isForChoice: boolean,
  ) {
    this.params = params;
    this.hierarchy = hierarchy;
    this.thrown = thrown;
    this.isForChoice = isForChoice;
    for (const { key } of params) this.bounds.set(key, { equal: [], lower: [], upper: [], open: [], unnamed: [] });
  }

  private boundsOf(type: JavaType): Bounds | undefined {
    return type.kind === "class" && type.typeParam !== undefined ? this.bounds.get(type.typeParam) : undefined;
  }

  /** `show(list)` with a `list` of type `ArrayList<?>` for `<T> void show(ArrayList<T> list)` (JLS §5.1.10). */
  capture(arg: JavaType, param: JavaType): void {
    for (const choice of choicesOf(arg) ?? []) this.capture(choice, param);
    if (choicesOf(arg) !== undefined) return;
    // What a call that is still open gives is no `?` yet.
    if (arg.kind !== "class" || param.kind !== "class" || isOpenType(arg)) return;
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
  below(value: JavaType, sup: JavaType): void {
    const sub = seenBy(sup, value);
    const choices = choicesOf(sub);
    if (choices !== undefined) {
      const places = this.boundsOf(sup);
      if (places !== undefined && choices.some(isOpenFunction)) {
        // `pick(f, c ? g : x -> x)`: what `T` is follows from the other arguments, if they say something.
        if (!this.isForChoice) this.waiting.push({ choices, place: sup });
        return;
      }
      // `c ? Function.identity() : x -> x + 1` does not count while Java chooses (JLS §15.12.2.2).
      const isLater = this.isForChoice && choices.some((t) => t.kind === "function" && t.paramTypes === null);
      for (const choice of choices) if (!isLater || !isOpenType(choice)) this.below(choice, sup);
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
    // An `ArrayList<E>` surely fits an `ArrayList<? super ArrayList<String>>` if `E` is a `String`.
    const lower = captureOf(sup)?.lower ?? null;
    if (lower !== null) {
      this.below(sub, lower);
      return;
    }
    if (sub.kind === "array" && sup.kind === "array") {
      this.below(sub.element, sup.element);
      return;
    }
    if (sub.kind !== "class" || sup.kind !== "class" || sup.typeArgs === undefined) return;
    if (sub.call !== undefined) this.connect(sub.call, sup);
    if (sub.call?.typeFor !== undefined) this.addCall(sub.call.typeFor, sup);
    const seen = this.hierarchy.asSuper(sub, sup.name);
    const alone = sub.call?.isUnnamed === true && sub.call.alone !== null ? this.hierarchy.asSuper(sub.call.alone, sup.name) : null;
    const isNameless = (i: number): boolean => alone?.typeArgs?.[i]?.kind === "wildcard";
    sup.typeArgs.forEach((arg, i) => {
      const own = seen?.typeArgs?.[i];
      if (own === undefined) return;
      const openness = opennessAt(sub, sup.name, i, this.hierarchy);
      if (this.isForChoice && sub.call !== undefined) {
        // What a lambda expression gives does not count yet (JLS §15.12.2.2).
        const declared = this.hierarchy.asSuper(sub.call.declared, sup.name)?.typeArgs?.[i];
        if (declared !== undefined && mentionsTypeParam(declared, sub.call.vague)) {
          const place = arg.kind !== "wildcard" ? arg : arg.isLower ? null : arg.bound;
          if (place !== null && this.boundsOf(place) !== undefined) this.unclear.add((place as ClassType).typeParam!);
          return;
        }
      }
      // Nothing is known, not even an `extends`.
      if (openness === "unknown" && (sub.call?.alone != null || sameType(upperBound(own), TYPE_OBJECT))) return;
      // A type without a name: see `connect`.
      if (openness === "limited" && isNameless(i)) return;
      if (openness === "limited" || openness === "unknown") {
        // `nullsFirst(comparing(Person::name))`: it compares nothing but persons. `same(numbers())` with
        // `<T extends Number> ArrayList<T> numbers()`: a list of nothing but numbers.
        const wanted = arg.kind === "wildcard" ? (arg.isLower ? arg.bound : null) : arg;
        if (wanted !== null) this.below(wanted, upperBound(own));
        return;
      }
      // `same(pick(f, g))`: what `f` takes and what `g` takes have nothing in common yet.
      if (openness === "adjustable" && own.kind === "wildcard" && own.bound === null) return;
      // `join(listOf(1), listOf(2.5))`: both lists may still become a `List<Number>`.
      if (openness === "adjustable" && this.boundsOf(arg) !== undefined) this.below(upperBound(own), arg);
      else if (openness === null && own.kind === "wildcard" && this.boundsOf(arg) !== undefined) this.sameAsQuestion.add((arg as ClassType).typeParam!);
      else this.contained(own, arg);
    });
  }

  /** What an inner call says although its types are still open. */
  private connect({ declared, alone, isUnnamed }: NonNullable<ClassType["call"]>, sup: ClassType): void {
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
      if (unnamed?.kind === "wildcard" && (isUnnamed === true || unnamed.bound !== null)) {
        input?.unnamed.push(upperBound(unnamed));
        if (isUnnamed === true && input !== undefined && arg.kind !== "wildcard") this.sameAsUnnamed.add((taken as ClassType).typeParam!);
      }
      // `comparing(Function.identity(), order)`: the inner call gives the same type back that it takes.
      sup.typeArgs!.forEach((given, k) => {
        if (i === k || paramAt(i) === undefined || paramAt(i) !== paramAt(k)) return;
        const wanted = given.kind !== "wildcard" ? given : given.isLower ? null : given.bound;
        if (wanted === null) return;
        for (const place of [taken, wanted]) if (this.boundsOf(place) !== undefined) this.unclear.add((place as ClassType).typeParam!);
        if (arg.kind !== "wildcard" && given.kind !== "wildcard") {
          this.unite(taken, wanted);
          return;
        }
        input?.upper.push(wanted);
        this.boundsOf(wanted)?.lower.push(taken);
      });
    });
  }

  /** `apply("a", Function.identity())` with a `Function<A, B>`: `A` and `B` are the same type. */
  private unite(a: JavaType, b: JavaType): void {
    const [known, other] = [this.boundsOf(a), this.boundsOf(b)];
    if (known === undefined || other === undefined) {
      this.same(a, b);
    } else if (known !== other) {
      for (const kind of ["equal", "lower", "upper", "open", "unnamed"] as const) known[kind].push(...other[kind]);
      this.bounds.set((b as ClassType).typeParam!, known);
    }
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
    const resultsFor = (types: ReadonlyMap<string, JavaType>): readonly JavaType[] =>
      source.resultsFor(shape.params.map((p) => substituteTypeParams(p, types)));
    this.functions.push({ shape, needsTypes: source.paramTypes === null, resultsFor });
  }

  /** `runWith("abc", same(x -> x.length()))`: with the type of `x`, the inner call says what it gives. */
  private addCall(typeFor: NonNullable<OpenCallType["typeFor"]>, sup: ClassType): void {
    const shape = this.isForChoice ? null : this.hierarchy.functionOf(sup);
    if (shape === null) return;
    const isInput = (arg: JavaType): boolean => this.keysIn([arg]).every((key) => this.keysIn(shape.params).includes(key));
    const resultsFor = (types: ReadonlyMap<string, JavaType>): readonly JavaType[] => {
      const typeArgs = sup.typeArgs!.map((arg): JavaType => (isInput(arg) ? substituteTypeParams(arg, types) : { kind: "wildcard", bound: null, isLower: false, isQuestion: true }));
      const type = typeFor({ ...sup, typeArgs });
      const result = type === null ? undefined : this.hierarchy.functionOf(settledType(type))?.returnType;
      return result === undefined ? [] : [result];
    };
    this.functions.push({ shape, needsTypes: true, resultsFor });
  }

  private keysIn(types: readonly JavaType[]): readonly string[] {
    return [...this.bounds.keys()].filter((key) => types.some((type) => mentionsTypeParam(type, new Set([key]))));
  }

  /**
   * The results of the functions, one after the other. The types of the parameters must be known
   * before; if they depend on the result of another function, that comes first (JLS §18.5.2.2).
   */
  useFunctions(): void {
    for (const { choices, place } of this.waiting) {
      const { equal, lower, upper } = this.boundsOf(place)!;
      const isKnown = equal.length + lower.length + upper.length > 0;
      for (const choice of choices) if (!isKnown || choice.kind === "function") this.below(choice, place);
    }
    while (this.functions.length > 0) {
      const isReady = ({ shape }: { readonly shape: FunctionShape }): boolean =>
        this.keysIn(shape.params).every((key) => {
          const { equal, lower } = this.bounds.get(key)!;
          return equal.length + lower.length > 0 || !this.functions.some((o) => o.shape !== shape && this.keysIn([o.shape.returnType]).includes(key));
        });
      const next = this.functions.splice(Math.max(0, this.functions.findIndex(isReady)), 1)[0]!;
      const inputs = this.keysIn(next.shape.params);
      const { types: solved, forArguments, mixed, guessed } = this.solve(TYPE_NULL);
      const types = forArguments ?? solved;
      if (next.needsTypes) {
        for (const key of inputs) {
          const known = this.bounds.get(key)!;
          const united = [...this.bounds].flatMap(([k, bounds]) => (bounds === known ? [k] : []));
          if (known.equal.length === 0) for (const k of united) this.chosen.add(k);
          if (guessed.has(key)) for (const k of united) this.assumed.add(k);
          // Both types of a mixed one still count.
          if (mixed?.has(key) !== true) known.equal.push(types.get(key)!);
        }
      }
      if (next.shape.returnType.kind === "void") continue;
      if (next.needsTypes) {
        const isGuess = inputs.some((key) => this.assumed.has(key) || this.unsure.has(key));
        for (const key of this.keysIn([next.shape.returnType])) {
          const { equal, lower } = this.bounds.get(key)!;
          if (equal.length + lower.length === 0) this.vague.add(key);
          if (isGuess) this.unsure.add(key);
        }
      }
      for (const result of next.resultsFor(types)) this.below(lateResult(result, next.needsTypes), next.shape.returnType);
    }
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
    // `Object[] x = same(both("a", "b"))`: a `String[]` already fits, so to Java it stays one.
    const isNeeded = (t: JavaType): boolean => !lower.every((l) => l.kind === "array" && isAssignableStrict(t, settledType(l), this.hierarchy));
    return (
      upper.find(
        (t) =>
          ((t.kind === "array" && isNeeded(t)) || (t.kind === "class" && t.typeArgs !== undefined)) &&
          !mentionsTypeParam(t, keys) &&
          lower.every((l) => isAssignableStrict(t, l, this.hierarchy)),
      ) ?? null
    );
  }

  /**
   * `run(person, pick(byName, same(x -> x)))`: a value whose type is settled, if the others can still
   * become the same.
   */
  private fittingAll(lower: readonly JavaType[]): { readonly type: ClassType; readonly place: JavaType } | undefined {
    const byCertainty = [...lower.filter((t) => !isOpenType(t)), ...lower.filter((t) => isOpenType(t) && t.openness !== "unknown")];
    for (const given of byCertainty) {
      const type = settledType(given);
      if (given.kind !== "class" || type.kind !== "class") continue;
      const place = this.withoutGuesses(type, [given]);
      if (!lower.every((l) => isAssignableStrict(place, l, this.hierarchy))) continue;
      // The place can still change the type of an open call, also from a type without a name.
      const result = isOpenType(given) ? withoutCaptures(place) : place;
      if (this.isForChoice || lower.every((l) => l.kind !== "class" || l.call?.gives?.(result) !== false)) return { type, place };
    }
    return undefined;
  }

  /** `type`, the type of these `values`, with a `?` where it is only a guess because nothing is known yet. */
  private withoutGuesses(type: JavaType, values: readonly JavaType[]): JavaType {
    if (type.kind !== "class" || type.typeArgs === undefined) return type;
    const isGuess = (i: number): boolean =>
      values.some((value) => value.kind === "class" && opennessAt(value, type.name, i, this.hierarchy) === "unknown");
    if (!type.typeArgs.some((_, i) => isGuess(i))) return type;
    return { ...type, typeArgs: type.typeArgs.map((arg, i) => (isGuess(i) ? { kind: "wildcard", bound: null, isLower: false } : arg)) };
  }

  /** What is known about a result `T` with these values. It gives an only one back as it is. */
  private callBehind(lower: readonly JavaType[], declared: ClassType, alone: JavaType): OpenCallType | null {
    const [only] = lower;
    if (lower.length === 1 && only?.kind === "class") return only.call ?? null;
    if (alone.kind !== "class" || alone.typeArgs === undefined) return null;
    const waiting = lower.flatMap((t) => (t.kind === "class" && t.call?.typeFor !== undefined ? [t.call.typeFor] : []));
    // `pick(same(x -> 1), same(x -> 2.5))`: all of them learn from the place what `x` is.
    const typeFor = (target: JavaType): JavaType | null => {
      const types = waiting.flatMap((ask) => ask(target) ?? []);
      return types.length < waiting.length ? null : commonSuperType(types, this.hierarchy);
    };
    const isUnnamed = lower.every((t) => t.kind === "class" && t.call?.isUnnamed === true);
    return { declared, alone, hasSeveral: true, isUnnamed, openness: new Map(), vague: new Set(), ...(waiting.length === lower.length ? { typeFor } : {}) };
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

  private canBeBoth(a: JavaType, b: JavaType): boolean {
    return this.canMeet(a, b) || isAssignableStrict(a, b, this.hierarchy) || isAssignableStrict(b, a, this.hierarchy);
  }

  /** `target`: whether the place of the result is known already. */
  solve(result: JavaType, hasTarget = false): InferredTypes {
    this.useDeclaredBounds();
    const keys = new Set(this.bounds.keys());
    const types = new Map<string, JavaType>();
    const guessed = new Set<string>();
    let openness: InferredTypes["openness"] = null;
    let call: OpenCallType | null = null;
    let values: readonly JavaType[] | undefined;
    const openParams = new Map<string, Openness>();
    const forArguments = new Map<string, JavaType>();
    const partlyGuessed = new Map<string, JavaType>();
    const intersections = new Set<string>();
    const unsolved = new Set([...this.notUnboxed, ...this.sameAsQuestion]);
    const unnamed = new Set<string>();
    const isAlone = ({ key, bound }: InferableParam): boolean => this.keysIn([bound]).every((other) => other === key);
    for (const { key, bound } of [...this.params.filter(isAlone), ...this.params.filter((p) => !isAlone(p))]) {
      const { equal, lower: given, open } = this.bounds.get(key)!;
      // `A` for `B`, where only the type of `A` says what it has in common with the others.
      const named = given.map((t) => substituteTypeParams(t, types)).filter((t) => this.boundsOf(t) === undefined);
      const lower = named.length > 0 ? named : given;
      const isInResult = mentionsTypeParam(result, new Set([key]));
      const takers = [...this.takersOf(key)];
      const upper = takers.flatMap((k) => this.bounds.get(k)!.upper).filter((t) => !mentionsTypeParam(t, keys));
      const exact = equal.find((t) => !mentionsTypeParam(t, keys));
      const captured = this.capturedType(key, bound, keys);
      if (result.kind === "class" && result.typeParam === key) values = lower.some(isOpenType) ? undefined : exact !== undefined ? [exact] : lower;
      if (captured !== undefined) {
        types.set(key, captured);
        intersections.add(key);
      } else if (exact !== undefined) {
        types.set(key, exact);
        if (this.assumed.has(key)) {
          guessed.add(key);
          if (isInResult) {
            openness = "unknown";
            openParams.set(key, "unknown");
          }
        } else if (isInResult && this.chosen.has(key) && (lower.length > 0 || !hasTarget)) {
          const own = lower.length > 0 ? "adjustable" : "limited";
          openness ??= own;
          openParams.set(key, own);
        }
      } else if (lower.length > 0) {
        const isResult = result.kind === "class" && result.typeParam === key;
        const alone = commonSuperType(lower, this.hierarchy, 2, "typeParam");
        const fitting = isResult ? this.fittingAll(lower) : undefined;
        // `<U, T extends ArrayList<U>>`: with `U`, the bound also says what `pick(listOf(1), listOf("a"))` has to give.
        const wanted = this.placeFor(lower, [...upper, substituteTypeParams(bound, types)], keys);
        const isQuestion = wanted?.kind === "class" && wanted.typeArgs?.some((arg) => arg.kind === "wildcard" && arg.isQuestion === true) === true;
        const isBetter = isQuestion && fitting !== undefined && isAssignableStrict(wanted, fitting.type, this.hierarchy);
        const common = (isBetter ? fitting.type : wanted) ?? fitting?.type ?? alone;
        const known = common === fitting?.type ? fitting.place : isResult && common === alone ? this.withoutGuesses(alone, lower) : common;
        if (known !== common) partlyGuessed.set(key, known);
        if (isResult && lower.some(isOpenType)) call = this.callBehind(lower, result, alone);
        const fitBound = !mentionsTypeParam(bound, keys) && lower.every((l) => isAssignableStrict(bound, l, this.hierarchy));
        // With nothing but `Object` in common, what the place or `extends` asks for is still true for all values.
        const isResultOrOpen = isResult || sameType(common, TYPE_OBJECT);
        const place = isResultOrOpen ? this.otherCommonType(common, lower, upper, keys) : undefined;
        if (place !== undefined && lower.every((l) => isAssignableStrict(bound, l, this.hierarchy))) intersections.add(key);
        types.set(key, place ?? (fitBound && sameType(common, TYPE_OBJECT) ? bound : common));
        const isAdjustable = isResult ? lower.some(isOpenType) : isInResult;
        const isUnknown = (t: JavaType): boolean => isOpenType(t) && t.openness === "unknown";
        if (isResult && (lower.every(isUnknown) || lower.some((t) => t.kind === "array" && isUnknown(t)))) openness = "unknown";
        else if (isAdjustable) openness ??= "adjustable";
        const isGuess = this.unsure.has(key) || given.every((t) => this.boundsOf(t) !== undefined);
        if (isInResult) openParams.set(key, isGuess ? "unknown" : "adjustable");
      } else {
        // `larger(number(), number())` with `<T extends Comparable<T>>`: nothing says what `T` compares with.
        if (mentionsTypeParam(bound, new Set([key])) && open.some((t) => !sameType(t, TYPE_OBJECT))) unsolved.add(key);
        if (this.isForChoice && this.sameAsUnnamed.has(key)) unsolved.add(key);
        // The type would not have a name then, so it cannot be an interface with one method either.
        const isNamed = upper.some((t) => isAssignableStrict(erasedType(bound), t, this.hierarchy));
        if (this.functionPlaces.has(key) && !isNamed && this.isRecursive(key)) unsolved.add(key);
        const places = upper.filter((t) => t.kind !== "primitive" && !mentionsTypeParam(t, keys));
        // `<A, B extends A>`: with nothing known about `B`, it is what `A` turns out to be.
        const isOtherParam = this.boundsOf(bound) !== undefined && places.length === 0;
        const known = isOtherParam ? bound : substituteTypeParams(bound, types);
        const least = mentionsTypeParam(known, keys) && !isOtherParam ? erasedType(bound) : known;
        const others = takers.map((k) => this.params.find((p) => p.key === k)!).filter((p) => p.key !== key);
        const isSelfBounded = (p: InferableParam): boolean => mentionsTypeParam(p.bound, new Set([p.key]));
        const classes = [
          ...takers.flatMap((k) => this.bounds.get(k)!.unnamed),
          ...others.filter((p) => !sameType(erasedType(p.bound), TYPE_OBJECT)).map((p) => erasedType(p.bound)),
        ];
        // `comparing(Function.identity(), Comparator.naturalOrder())`: Java then takes `Object`, which has no such order.
        const needsOrder = takers.some((k) => this.bounds.get(k)!.unnamed.some((t) => !sameType(t, TYPE_OBJECT)));
        if (this.isForChoice && this.unclear.has(key) && needsOrder) unsolved.add(key);
        const isOpen = upper.length === 0 && classes.length === 0;
        if (isOpen) guessed.add(key);
        if (upper.length === 0 && (takers.some((k) => this.bounds.get(k)!.unnamed.length > 0) || [{ key, bound }, ...others].some(isSelfBounded))) {
          unnamed.add(key);
        }
        if ((upper.length === 0 || !hasTarget) && isInResult) {
          const isResult = result.kind === "class" && result.typeParam === key;
          openness = isOpen || isResult || openness === "unknown" ? "unknown" : "limited";
          openParams.set(key, isOpen || isResult ? "unknown" : "limited");
        }
        const both = this.narrowest([least, ...classes, ...places]);
        const place = both === undefined ? this.narrowest(places) : undefined;
        if (place !== undefined && this.canMeet(least, place)) intersections.add(key);
        // `Comparator<? extends Animal> c = comparing((Tag t) -> t.id())`: something that is both.
        if (both === undefined && place === undefined && places.length > 1 && places.every((a, i) => places.slice(i + 1).every((b) => this.canBeBoth(a, b)))) {
          types.set(key, upperBound(places.at(-1)!));
          forArguments.set(key, upperBound(places[0]!));
          continue;
        }
        // `<S extends T>` in a `Box<?>`: the unknown type of the box itself always fits.
        if (least.kind === "wildcard" && places.every((t) => isAssignableStrict(t, upperBound(least), this.hierarchy))) {
          intersections.add(key);
        }
        const { keys: thrownKeys = [], unchecked = TYPE_OBJECT } = this.thrown ?? {};
        const isUnchecked =
          thrownKeys.includes(key) && [least, ...places].every((t) => isAssignableStrict(t, unchecked, this.hierarchy));
        // A type without a name still takes what its `? super Dog` allows.
        const inner = places.map((t) => captureOf(t)?.lower).find((t) => t != null && places.every((p) => isAssignableStrict(p, t, this.hierarchy)));
        types.set(key, isUnchecked ? unchecked : upperBound(both ?? place ?? inner ?? least));
      }
    }
    // A bound or a value may name other parameters: `<A, B extends A>`.
    for (const _ of this.params) {
      for (const [key, type] of types) types.set(key, substituteTypeParams(type, types));
      for (const { key } of this.params) {
        const { equal, lower } = this.bounds.get(key)!;
        const isGuess = (t: JavaType): boolean => t.kind === "class" && t.typeParam !== undefined && guessed.has(t.typeParam);
        if (equal.length === 0 && lower.length > 0 && lower.every(isGuess)) guessed.add(key);
      }
    }
    for (const [key, type] of types) types.set(key, withoutResult(type));
    const both = forArguments.size === 0 ? {} : { forArguments: new Map([...types, ...forArguments]), mixed: new Set(forArguments.keys()) };
    return { types, openness, openParams, vague: this.vague, call, guessed, unnamed, intersections, unsolved, partlyGuessed, ...(values === undefined ? {} : { values }), ...both };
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
  thrown: ThrownTypeParams | null = null,
  isForChoice = false,
): InferredTypes {
  // `run(new Job<>())`: what the argument is still looking for has to do with the type parameter as well.
  const limits = (arg: JavaType | undefined, param: JavaType, key: string): boolean =>
    arg !== undefined &&
    isOpenType(arg) &&
    mentionsTypeParam(param, new Set([key])) &&
    !isAssignableStrict(thrown!.unchecked, settledType(arg), hierarchy);
  const free = thrown && { ...thrown, keys: thrown.keys.filter((key) => !paramTypes.some((p, i) => limits(argTypes[i], p, key))) };
  const inference = new Inference(params, hierarchy, free, isForChoice);
  paramTypes.forEach((param, i) => {
    const arg = argTypes[i];
    if (arg === undefined || arg.kind === "void") return;
    inference.below(arg, param);
    inference.capture(arg, param);
  });
  if (target?.kind === "primitive") inference.unboxed(returnType, target);
  else if (target !== null) inference.below(returnType, target);
  inference.useFunctions();
  return inference.solve(returnType, target !== null);
}
