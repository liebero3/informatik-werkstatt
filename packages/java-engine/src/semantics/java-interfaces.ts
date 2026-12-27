/**
 * The interfaces behind `for (x : list)`, sorting and maps, written in Java
 * (`@oide/java-engine/semantics`). They hold the methods the workshop implements; names and
 * parameters follow the public Java API documentation.
 *
 * Clean-room MIT implementation. Zero external dependencies, zero DOM types, zero `node:*` imports.
 */

import {
  functionInterfaceNames,
  getFunctionsSource,
  qualifiedFunctionInterfaceName,
  usesFunctions,
} from "./java-functions.js";
import { qualifiedThrowableName, withLibraryNames } from "./java-throwables.js";

export const INTERFACES_URI = "stdlib:///lang/Interfaces.java";

const PACKAGES = {
  Comparable: "java.lang",
  Iterable: "java.lang",
  Iterator: "java.util",
  Collection: "java.util",
  Set: "java.util",
  Map: "java.util",
  Entry: "java.util.Map",
} as const;
export type JavaInterfaceName = keyof typeof PACKAGES;

/** Methods that take functions. Programs without functions do not get them. */
const FUNCTION_PARTS = {
  Iterable: `
  default void forEach(Consumer<? super T> action) {
    OideInternal.requireNonNull(action);
    for (T t : this) { action.accept(t); }
  }`,
  Iterator: `
  default void forEachRemaining(Consumer<? super E> action) {
    OideInternal.requireNonNull(action);
    while (hasNext()) { action.accept(next()); }
  }`,
  Collection: `
  default boolean removeIf(Predicate<? super E> filter) {
    OideInternal.requireNonNull(filter);
    boolean removed = false;
    Iterator<E> each = iterator();
    while (each.hasNext()) {
      if (filter.test(each.next())) {
        each.remove();
        removed = true;
      }
    }
    return removed;
  }`,
  Map: `
  void forEach(BiConsumer<? super K, ? super V> action);
  void replaceAll(BiFunction<? super K, ? super V, ? extends V> function);
  V computeIfAbsent(K key, Function<? super K, ? extends V> mappingFunction);
  V computeIfPresent(K key, BiFunction<? super K, ? super V, ? extends V> remappingFunction);
  V compute(K key, BiFunction<? super K, ? super V, ? extends V> remappingFunction);
  V merge(K key, V value, BiFunction<? super V, ? super V, ? extends V> remappingFunction);`,
  Entry: `
    static <K extends Comparable<? super K>, V> Comparator<Entry<K, V>> comparingByKey() {
      return (c1, c2) -> c1.getKey().compareTo(c2.getKey());
    }
    static <K, V extends Comparable<? super V>> Comparator<Entry<K, V>> comparingByValue() {
      return (c1, c2) -> c1.getValue().compareTo(c2.getValue());
    }
    static <K, V> Comparator<Entry<K, V>> comparingByKey(Comparator<? super K> cmp) {
      OideInternal.requireNonNull(cmp);
      return (c1, c2) -> cmp.compare(c1.getKey(), c2.getKey());
    }
    static <K, V> Comparator<Entry<K, V>> comparingByValue(Comparator<? super V> cmp) {
      OideInternal.requireNonNull(cmp);
      return (c1, c2) -> cmp.compare(c1.getValue(), c2.getValue());
    }`,
} as const;

const COLLECTIONS_SOURCE = `
public interface Comparable<T> { int compareTo(T o); }

public interface Iterable<T> {
  Iterator<T> iterator();${FUNCTION_PARTS.Iterable}
}

public interface Iterator<E> {
  boolean hasNext();
  E next();
  default void remove() { OideInternal.throwUnsupportedOperation("remove"); }${FUNCTION_PARTS.Iterator}
}

public interface Collection<E> extends Iterable<E> {
  int size();
  boolean isEmpty();
  boolean contains(Object o);
  boolean add(E e);
  boolean remove(Object o);
  void clear();${FUNCTION_PARTS.Collection}
}

public interface Set<E> extends Collection<E> { }

public interface Map<K, V> {
  int size();
  boolean isEmpty();
  V get(Object key);
  V put(K key, V value);
  V getOrDefault(Object key, V defaultValue);
  boolean containsKey(Object key);
  V remove(Object key);
  void clear();
  Set<K> keySet();
  Collection<V> values();
  Set<Entry<K, V>> entrySet();${FUNCTION_PARTS.Map}

  interface Entry<K, V> {
    K getKey();
    V getValue();
    V setValue(V value);${FUNCTION_PARTS.Entry}
  }
}
`;

export function isJavaInterface(name: string): name is JavaInterfaceName {
  return Object.hasOwn(PACKAGES, name);
}

/** Also `Runnable`, `Comparator` and the interfaces of `java.util.function`. */
export function isLibraryInterface(name: string): boolean {
  return isJavaInterface(name) || qualifiedFunctionInterfaceName(name) !== null;
}

/** Own classes cannot implement these here: Java demands methods the workshop does not have. */
export function isImplementableInterface(name: string): boolean {
  return !["Collection", "Set", "Map"].includes(name);
}

/** `Iterator` -> `java.util.Iterator`; `null` for classes that are not in this file. */
export function qualifiedInterfaceName(name: string): string | null {
  if (!isJavaInterface(name)) return qualifiedFunctionInterfaceName(name);
  return name === "Entry" ? "java.util.Map$Entry" : `${PACKAGES[name]}.${name}`;
}

/** `text` with library classes that own classes hide under their full name: `java.lang.Exception`. */
export function withQualifiedNames(text: string): string {
  return text.replace(/\$Java\$(\w+)/g, (_, name: string) => {
    return qualifiedThrowableName(name) ?? qualifiedInterfaceName(name)?.replace("$", ".") ?? name;
  });
}

/** Whether a program with this file needs the interfaces of the collections; every enum is a `Comparable`. */
function usesCollections(source: string): boolean {
  return /\b(?:Comparable|Iterable|Iterator|Collection|Set|Map|enum)\b/.test(source);
}

interface LibraryInterfaces {
  readonly source: string;
  /** `Comparable`, `Iterable` and the other interfaces of the collections are there. */
  readonly hasCollections: boolean;
}

/**
 * Java source of the interfaces that a program of `files` needs. Own classes of the same name take
 * precedence, as in Java.
 */
export function getLibraryInterfaces(
  files: readonly { readonly uri: string; readonly source: string }[],
  ownClassNames: ReadonlySet<string>,
): LibraryInterfaces {
  const hasFunctions = files.some(({ uri, source }) => !uri.startsWith("stdlib:") && usesFunctions(source));
  const sources = files.map(({ source }) => source);
  let functions = getFunctionsSource(sources);
  const hasCollections = [...sources, functions].some(usesCollections);
  if (!hasCollections) return { source: withLibraryInterfaces(functions, ownClassNames), hasCollections };
  let collections = COLLECTIONS_SOURCE;
  if (hasFunctions) functions = getFunctionsSource([...sources, collections]);
  else for (const part of Object.values(FUNCTION_PARTS)) collections = collections.replace(part, "");
  return { source: withLibraryInterfaces(collections + functions, ownClassNames), hasCollections };
}

/** Library `source` in which an interface keeps its meaning although an own class has the same name. */
export function withLibraryInterfaces(source: string, ownClassNames: ReadonlySet<string>): string {
  return withLibraryNames(source, [...Object.keys(PACKAGES), ...functionInterfaceNames()], ownClassNames);
}
