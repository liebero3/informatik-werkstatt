/**
 * The interfaces behind `for (x : list)`, sorting and maps, written in Java
 * (`@oide/java-engine/semantics`). They hold the methods the workshop implements; names and
 * parameters follow the public Java API documentation.
 *
 * Clean-room MIT implementation. Zero external dependencies, zero DOM types, zero `node:*` imports.
 */

import { withLibraryNames } from "./java-throwables.js";

export const INTERFACES_URI = "stdlib:///lang/Interfaces.java";

/** Their packages are in `LIBRARY_PACKAGES`. */
export const JAVA_INTERFACES = ["Comparable", "Iterable", "Iterator", "Collection", "Set", "Map", "Entry"] as const;
export type JavaInterfaceName = (typeof JAVA_INTERFACES)[number];

const SOURCE = `
public interface Comparable<T> { int compareTo(T o); }

public interface Iterable<T> { Iterator<T> iterator(); }

public interface Iterator<E> {
  boolean hasNext();
  E next();
  default void remove() { OideInternal.throwUnsupportedOperation("remove"); }
}

public interface Collection<E> extends Iterable<E> {
  int size();
  boolean isEmpty();
  boolean contains(Object o);
  boolean add(E e);
  boolean remove(Object o);
  void clear();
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
  Set<Entry<K, V>> entrySet();

  interface Entry<K, V> {
    K getKey();
    V getValue();
    V setValue(V value);
  }
}
`;

export function isJavaInterface(name: string): name is JavaInterfaceName {
  return (JAVA_INTERFACES as readonly string[]).includes(name);
}

/** Own classes cannot implement these here: Java demands methods the workshop does not have. */
export function isImplementableInterface(name: string): boolean {
  return !["Collection", "Set", "Map"].includes(name);
}

/** Whether a program with this file needs the interfaces; every enum is a `Comparable`. */
export function usesInterfaces(source: string): boolean {
  return /\b(?:Comparable|Iterable|Iterator|Collection|Set|Map|enum)\b/.test(source);
}

/** Java source of the interfaces. Own classes of the same name take precedence, as in Java. */
export function getInterfacesSource(ownClassNames: ReadonlySet<string>): string {
  return withLibraryNames(SOURCE, JAVA_INTERFACES, ownClassNames);
}
