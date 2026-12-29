/**
 * Where Java may see the result of a call as another type than the workshop does (see `OtherView`).
 * It matters only if Java would then choose another method; the workshop reports such a call instead
 * of running one of them.
 *
 * Clean-room MIT implementation. Zero external dependencies, zero DOM types,
 * zero `node:*` imports.
 */

import {
  choicesOf,
  mentionsTypeParam,
  sameType,
  TYPE_OBJECT,
  type BoundedParam,
  type ClassType,
  type JavaType,
  type Openness,
  type OtherView,
  type Wildcard,
} from "./types.js";

/** `ArrayList<T>` for `ArrayList<? extends T>` and `ArrayList<Object>` for `ArrayList<? super T>`, if `T` is one of `keys`. */
export function withoutQuestions(type: JavaType, keys: ReadonlySet<string>): JavaType {
  const isOwn = (arg: JavaType): arg is Wildcard => arg.kind === "wildcard" && arg.bound !== null && mentionsTypeParam(arg.bound, keys);
  if (type.kind !== "class" || type.typeArgs?.some(isOwn) !== true) return type;
  return { ...type, typeArgs: type.typeArgs.map((arg) => (!isOwn(arg) ? arg : arg.isLower ? TYPE_OBJECT : arg.bound!)) };
}

/** `ArrayList<Object>` for `pick(listOf(1), listOf("a"))`, if nothing says more about it than that. */
export function sharedViews(type: JavaType, openness: Openness | null, fits: (target: JavaType) => boolean): readonly OtherView[] {
  const isAny = (arg: JavaType): boolean => arg.kind === "wildcard" && arg.bound === null;
  if (type.kind !== "class" || openness !== "adjustable" || type.typeArgs?.some(isAny) !== true) return [];
  const shared: JavaType = { ...type, typeArgs: type.typeArgs.map((arg) => (isAny(arg) ? TYPE_OBJECT : arg)) };
  return fits(shared) ? [{ type: shared, isForInference: true }] : [];
}

/** The other types Java may take for a value of this type. */
export function otherViewsOf(type: JavaType, isForInference: boolean): readonly OtherView[] {
  if (type.kind !== "class" && type.kind !== "array") return [];
  const { choices } = type;
  if (choices === undefined) {
    return (type.otherViews ?? []).filter((view) => isForInference || !view.isForInference);
  }
  return choices.flatMap((choice, i) =>
    otherViewsOf(choice, isForInference).map((view) => ({ ...view, type: { ...type, choices: choices.with(i, view.type) } })),
  );
}

/** See `ClassType.isVague`. */
export function isVagueType(type: JavaType): boolean {
  const choices = choicesOf(type);
  if (choices !== undefined) return choices.every(isVagueType);
  return (type.kind === "class" || type.kind === "array") && type.isVague === true;
}

/** `ArrayList<?>`, `ArrayList<? extends Dog>` */
export function hasQuestion(type: JavaType): boolean {
  return type.kind === "class" && type.typeArgs?.some((arg) => arg.kind === "wildcard") === true;
}

/** See `OpenCallType.onlyKnown`. */
export function onlyKnownOf(type: JavaType): BoundedParam | undefined {
  if (type.kind !== "class") return undefined;
  return type.choices === undefined ? type.call?.onlyKnown : type.choices.map(onlyKnownOf).find((param) => param !== undefined);
}

/**
 * Whether Java and the workshop may not agree on a value about which only `given` is known: for a
 * `param` like `T extends Comparable<T>` or `Comparable<T>`, Java compares the bounds with each other.
 */
export function isUnsureBetween(given: BoundedParam, param: ClassType, typeParams: readonly BoundedParam[]): boolean {
  const isSelfBounded = ({ key, bound }: BoundedParam): boolean => mentionsTypeParam(bound, new Set([key]));
  const { bound } = given;
  const hasTypeArgs = bound.kind === "class" && bound.typeArgs !== undefined;
  const own = typeParams.find(({ key }) => key === param.typeParam);
  if (own !== undefined) return isSelfBounded(own) || (hasTypeArgs && !sameType(own.bound, TYPE_OBJECT));
  return hasTypeArgs && param.typeArgs !== undefined && param.name === bound.name && (typeParams.length > 0 || isSelfBounded(given));
}
