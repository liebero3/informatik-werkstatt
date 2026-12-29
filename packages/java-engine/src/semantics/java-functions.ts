/**
 * `Runnable`, `Comparator` and the interfaces of `java.util.function`, written in Java
 * (`@oide/java-engine/semantics`). Names, parameters and behavior follow the public Java API
 * documentation. A program only gets the interfaces it needs.
 *
 * Clean-room MIT implementation. Zero external dependencies, zero DOM types, zero `node:*` imports.
 */

const FUNCTION_PACKAGE = "java.util.function";

/** Java source by the name of the interface. `$` starts names of the workshop's own helpers. */
const SOURCES: ReadonlyMap<string, string> = new Map(
  Object.entries({
    Runnable: "public interface Runnable { void run(); }",
    Supplier: "public interface Supplier<T> { T get(); }",
    BooleanSupplier: "public interface BooleanSupplier { boolean getAsBoolean(); }",
    Consumer: `public interface Consumer<T> {
  void accept(T t);
  default Consumer<T> andThen(Consumer<? super T> after) {
    OideInternal.requireNonNull(after);
    return t -> { accept(t); after.accept(t); };
  }
}`,
    BiConsumer: `public interface BiConsumer<T, U> {
  void accept(T t, U u);
  default BiConsumer<T, U> andThen(BiConsumer<? super T, ? super U> after) {
    OideInternal.requireNonNull(after);
    return (l, r) -> { accept(l, r); after.accept(l, r); };
  }
}`,
    Function: `public interface Function<T, R> {
  R apply(T t);
  default <V> Function<V, R> compose(Function<? super V, ? extends T> before) {
    OideInternal.requireNonNull(before);
    return v -> apply(before.apply(v));
  }
  default <V> Function<T, V> andThen(Function<? super R, ? extends V> after) {
    OideInternal.requireNonNull(after);
    return t -> after.apply(apply(t));
  }
  static <T> Function<T, T> identity() { return t -> t; }
}`,
    BiFunction: `public interface BiFunction<T, U, R> {
  R apply(T t, U u);
  default <V> BiFunction<T, U, V> andThen(Function<? super R, ? extends V> after) {
    OideInternal.requireNonNull(after);
    return (t, u) -> after.apply(apply(t, u));
  }
}`,
    UnaryOperator: `public interface UnaryOperator<T> extends Function<T, T> {
  static <T> UnaryOperator<T> identity() { return t -> t; }
}`,
    BinaryOperator: `public interface BinaryOperator<T> extends BiFunction<T, T, T> {
  static <T> BinaryOperator<T> minBy(Comparator<? super T> comparator) {
    OideInternal.requireNonNull(comparator);
    return (a, b) -> comparator.compare(a, b) <= 0 ? a : b;
  }
  static <T> BinaryOperator<T> maxBy(Comparator<? super T> comparator) {
    OideInternal.requireNonNull(comparator);
    return (a, b) -> comparator.compare(a, b) >= 0 ? a : b;
  }
}`,
    Predicate: `public interface Predicate<T> {
  boolean test(T t);
  default Predicate<T> and(Predicate<? super T> other) {
    OideInternal.requireNonNull(other);
    return t -> test(t) && other.test(t);
  }
  default Predicate<T> negate() { return t -> !test(t); }
  default Predicate<T> or(Predicate<? super T> other) {
    OideInternal.requireNonNull(other);
    return t -> test(t) || other.test(t);
  }
  static <T> Predicate<T> isEqual(Object targetRef) {
    return object -> targetRef == null ? object == null : targetRef.equals(object);
  }
  static <T> Predicate<T> not(Predicate<? super T> target) {
    OideInternal.requireNonNull(target);
    return (Predicate<T>) target.negate();
  }
}`,
    BiPredicate: `public interface BiPredicate<T, U> {
  boolean test(T t, U u);
  default BiPredicate<T, U> and(BiPredicate<? super T, ? super U> other) {
    OideInternal.requireNonNull(other);
    return (t, u) -> test(t, u) && other.test(t, u);
  }
  default BiPredicate<T, U> negate() { return (t, u) -> !test(t, u); }
  default BiPredicate<T, U> or(BiPredicate<? super T, ? super U> other) {
    OideInternal.requireNonNull(other);
    return (t, u) -> test(t, u) || other.test(t, u);
  }
}`,
    Comparator: `public interface Comparator<T> {
  int compare(T o1, T o2);
  boolean equals(Object obj);

  default Comparator<T> reversed() { return new $Reversed<T>(this); }
  default Comparator<T> thenComparing(Comparator<? super T> other) {
    OideInternal.requireNonNull(other);
    return (c1, c2) -> {
      int res = compare(c1, c2);
      return res != 0 ? res : other.compare(c1, c2);
    };
  }
  default <U> Comparator<T> thenComparing(Function<? super T, ? extends U> keyExtractor, Comparator<? super U> keyComparator) {
    return thenComparing(comparing(keyExtractor, keyComparator));
  }
  default <U extends Comparable<? super U>> Comparator<T> thenComparing(Function<? super T, ? extends U> keyExtractor) {
    return thenComparing(comparing(keyExtractor));
  }
  default Comparator<T> thenComparingInt(ToIntFunction<? super T> keyExtractor) {
    return thenComparing(comparingInt(keyExtractor));
  }
  default Comparator<T> thenComparingLong(ToLongFunction<? super T> keyExtractor) {
    return thenComparing(comparingLong(keyExtractor));
  }
  default Comparator<T> thenComparingDouble(ToDoubleFunction<? super T> keyExtractor) {
    return thenComparing(comparingDouble(keyExtractor));
  }

  static <T extends Comparable<? super T>> Comparator<T> reverseOrder() { return (Comparator<T>) $ReverseOrder.INSTANCE; }
  static <T extends Comparable<? super T>> Comparator<T> naturalOrder() { return (Comparator<T>) $NaturalOrder.INSTANCE; }
  static <T> Comparator<T> nullsFirst(Comparator<? super T> comparator) { return new $NullComparator<T>(true, comparator); }
  static <T> Comparator<T> nullsLast(Comparator<? super T> comparator) { return new $NullComparator<T>(false, comparator); }
  static <T, U> Comparator<T> comparing(Function<? super T, ? extends U> keyExtractor, Comparator<? super U> keyComparator) {
    OideInternal.requireNonNull(keyExtractor);
    OideInternal.requireNonNull(keyComparator);
    return (c1, c2) -> keyComparator.compare(keyExtractor.apply(c1), keyExtractor.apply(c2));
  }
  static <T, U extends Comparable<? super U>> Comparator<T> comparing(Function<? super T, ? extends U> keyExtractor) {
    OideInternal.requireNonNull(keyExtractor);
    return (c1, c2) -> keyExtractor.apply(c1).compareTo(keyExtractor.apply(c2));
  }
  static <T> Comparator<T> comparingInt(ToIntFunction<? super T> keyExtractor) {
    OideInternal.requireNonNull(keyExtractor);
    return (c1, c2) -> Integer.compare(keyExtractor.applyAsInt(c1), keyExtractor.applyAsInt(c2));
  }
  static <T> Comparator<T> comparingLong(ToLongFunction<? super T> keyExtractor) {
    OideInternal.requireNonNull(keyExtractor);
    // The program may have an own class Long.
    return (c1, c2) -> {
      long a = keyExtractor.applyAsLong(c1);
      long b = keyExtractor.applyAsLong(c2);
      return a < b ? -1 : a > b ? 1 : 0;
    };
  }
  static <T> Comparator<T> comparingDouble(ToDoubleFunction<? super T> keyExtractor) {
    OideInternal.requireNonNull(keyExtractor);
    return (c1, c2) -> Double.compare(keyExtractor.applyAsDouble(c1), keyExtractor.applyAsDouble(c2));
  }
}

class $NaturalOrder implements Comparator<Comparable<Object>> {
  static final $NaturalOrder INSTANCE = new $NaturalOrder();
  public int compare(Comparable<Object> c1, Comparable<Object> c2) { return c1.compareTo(c2); }
  public Comparator<Comparable<Object>> reversed() { return $ReverseOrder.INSTANCE; }
  public String toString() { return "INSTANCE"; }
}

class $ReverseOrder implements Comparator<Comparable<Object>> {
  static final $ReverseOrder INSTANCE = new $ReverseOrder();
  public int compare(Comparable<Object> c1, Comparable<Object> c2) { return c2.compareTo(c1); }
  public Comparator<Comparable<Object>> reversed() { return $NaturalOrder.INSTANCE; }
}

class $Reversed<T> implements Comparator<T> {
  private final Comparator<T> cmp;
  $Reversed(Comparator<T> cmp) { this.cmp = cmp; }
  public int compare(T t1, T t2) { return cmp.compare(t2, t1); }
  public Comparator<T> reversed() { return cmp; }
  public boolean equals(Object o) { return o == this || (o instanceof $Reversed && cmp.equals((($Reversed) o).cmp)); }
  public int hashCode() { return cmp.hashCode() ^ -2147483648; }
}

class $NullComparator<T> implements Comparator<T> {
  private final boolean nullFirst;
  private final Comparator<T> real;
  $NullComparator(boolean nullFirst, Comparator<? super T> real) {
    this.nullFirst = nullFirst;
    this.real = (Comparator<T>) real;
  }
  public int compare(T a, T b) {
    if (a == null) { return b == null ? 0 : (nullFirst ? -1 : 1); }
    if (b == null) { return nullFirst ? 1 : -1; }
    return real == null ? 0 : real.compare(a, b);
  }
  public Comparator<T> reversed() { return new $NullComparator<T>(!nullFirst, real == null ? null : real.reversed()); }
  public Comparator<T> thenComparing(Comparator<? super T> other) {
    OideInternal.requireNonNull(other);
    return new $NullComparator<T>(nullFirst, real == null ? other : real.thenComparing(other));
  }
}`,
    ...Object.fromEntries(
      [["Int", "int"], ["Long", "long"], ["Double", "double"]].flatMap(([name, type]) => numberInterfaces(name!, type!)),
    ),
  }),
);

function numberInterfaces(name: string, type: string): [string, string][] {
  const [consumer, predicate, operator] = [`${name}Consumer`, `${name}Predicate`, `${name}UnaryOperator`];
  return [
    [`${name}Supplier`, `public interface ${name}Supplier { ${type} getAs${name}(); }`],
    [
      consumer,
      `public interface ${consumer} {
  void accept(${type} value);
  default ${consumer} andThen(${consumer} after) {
    OideInternal.requireNonNull(after);
    return t -> { accept(t); after.accept(t); };
  }
}`,
    ],
    [
      predicate,
      `public interface ${predicate} {
  boolean test(${type} value);
  default ${predicate} and(${predicate} other) {
    OideInternal.requireNonNull(other);
    return value -> test(value) && other.test(value);
  }
  default ${predicate} negate() { return value -> !test(value); }
  default ${predicate} or(${predicate} other) {
    OideInternal.requireNonNull(other);
    return value -> test(value) || other.test(value);
  }
}`,
    ],
    [
      operator,
      `public interface ${operator} {
  ${type} applyAs${name}(${type} operand);
  default ${operator} compose(${operator} before) {
    OideInternal.requireNonNull(before);
    return v -> applyAs${name}(before.applyAs${name}(v));
  }
  default ${operator} andThen(${operator} after) {
    OideInternal.requireNonNull(after);
    return t -> after.applyAs${name}(applyAs${name}(t));
  }
  static ${operator} identity() { return t -> t; }
}`,
    ],
    [`${name}BinaryOperator`, `public interface ${name}BinaryOperator { ${type} applyAs${name}(${type} left, ${type} right); }`],
    [`${name}Function`, `public interface ${name}Function<R> { R apply(${type} value); }`],
    [`To${name}Function`, `public interface To${name}Function<T> { ${type} applyAs${name}(T value); }`],
    [`To${name}BiFunction`, `public interface To${name}BiFunction<T, U> { ${type} applyAs${name}(T t, U u); }`],
    [`Obj${name}Consumer`, `public interface Obj${name}Consumer<T> { void accept(T t, ${type} value); }`],
    ...[["Int", "int"], ["Long", "long"], ["Double", "double"]]
      .filter(([target]) => target !== name)
      .map(([target, result]): [string, string] => [
        `${name}To${target}Function`,
        `public interface ${name}To${target}Function { ${result} applyAs${target}(${type} value); }`,
      ]),
  ];
}

/** Methods of the collections that take a function or give a `Comparator`. A test compares the list with the library. */
const METHODS_WITH_FUNCTIONS: readonly string[] = [
  "comparingByKey", "comparingByValue", "compute", "computeIfAbsent", "computeIfPresent", "forEach", "forEachRemaining",
  "merge", "removeIf", "replaceAll", "sort",
];

const NAMES = new RegExp(`\\b(?:${[...SOURCES.keys()].join("|")})\\b`, "g");
const USE_OF_FUNCTIONS = new RegExp(`->|::|\\b(?:${METHODS_WITH_FUNCTIONS.join("|")})\\b|${NAMES.source}`);

/** Whether a program with this file needs the parts of the library that work with functions. */
export function usesFunctions(source: string): boolean {
  return USE_OF_FUNCTIONS.test(source);
}

export function functionInterfaceNames(): readonly string[] {
  return [...SOURCES.keys()];
}

/** `interface Function<T, R>` by the name `Function`, without the workshop's own helpers. */
export function functionInterfaceHeaders(): ReadonlyMap<string, string> {
  const isPublic = ([name]: readonly [string, string]): boolean => !name.startsWith("$");
  return new Map(
    [...SOURCES].filter(isPublic).map(([name, source]) => [name, /interface [^{]*?(?= extends| \{)/.exec(source)![0]]),
  );
}

/** `Consumer` -> `java.util.function.Consumer`; `null` for other names. */
export function qualifiedFunctionInterfaceName(name: string): string | null {
  if (!SOURCES.has(name)) return null;
  if (name === "Runnable") return `java.lang.${name}`;
  return name === "Comparator" ? `java.util.${name}` : `${FUNCTION_PACKAGE}.${name}`;
}

/** Java source of the interfaces named in `sources` and of those they need themselves. */
export function getFunctionsSource(sources: readonly string[]): string {
  const needed = new Set<string>();
  const add = (source: string): void => {
    for (const [name] of source.matchAll(NAMES)) {
      if (needed.has(name)) continue;
      needed.add(name);
      add(SOURCES.get(name)!);
    }
  };
  sources.forEach(add);
  return [...needed].map((name) => SOURCES.get(name)!).join("\n\n");
}
