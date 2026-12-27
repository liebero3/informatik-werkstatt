/**
 * Clean-Room MIT Pure-Java Implementation of Q2 Collections & `StringBuilder`
 * (`@oide/java-engine/stdlib`).
 *
 * Implemented strictly from the public Java SE API specification:
 *   1. `ArrayList<E>`
 *   2. `HashMap<K, V>`
 *   3. `StringBuilder`
 *
 * Iron rule: 100% Pure-Java bytecode — zero JS re-entrancy, zero external deps.
 */

import type { SourceFileInput } from "../semantics/index.js";
import { extractDeclaredTypeNames } from "./source-scan.js";

export const Q2_ARRAY_LIST_SOURCE = `public class ArrayList<E> {
  private Object[] elements;
  private int size;

  public ArrayList() {
    this.elements = new Object[10];
    this.size = 0;
  }

  public ArrayList(int initialCapacity) {
    if (initialCapacity < 0) {
      OideInternal.throwIllegalArgument("Illegal Capacity: " + initialCapacity);
    }
    this.elements = new Object[initialCapacity];
    this.size = 0;
  }

  private void ensureCapacity(int minCapacity) {
    if (minCapacity <= this.elements.length) {
      return;
    }
    int oldCap = this.elements.length;
    int newCap = oldCap == 0 ? 10 : oldCap + (oldCap >> 1);
    if (newCap < minCapacity) {
      newCap = minCapacity;
    }
    Object[] next = new Object[newCap];
    for (int i = 0; i < this.size; i++) {
      next[i] = this.elements[i];
    }
    this.elements = next;
  }

  public boolean add(E e) {
    this.ensureCapacity(this.size + 1);
    this.elements[this.size] = e;
    this.size = this.size + 1;
    return true;
  }

  public void add(int index, E element) {
    if (index < 0 || index > this.size) {
      OideInternal.throwIndexOutOfBounds("Index: " + index + ", Size: " + this.size);
    }
    this.ensureCapacity(this.size + 1);
    for (int i = this.size; i > index; i--) {
      this.elements[i] = this.elements[i - 1];
    }
    this.elements[index] = element;
    this.size = this.size + 1;
  }

  public E get(int index) {
    if (index < 0 || index >= this.size) {
      OideInternal.throwIndexOutOfBounds("Index " + index + " out of bounds for length " + this.size);
    }
    return (E) this.elements[index];
  }

  public E set(int index, E element) {
    if (index < 0 || index >= this.size) {
      OideInternal.throwIndexOutOfBounds("Index " + index + " out of bounds for length " + this.size);
    }
    E old = (E) this.elements[index];
    this.elements[index] = element;
    return old;
  }

  public E remove(int index) {
    if (index < 0 || index >= this.size) {
      OideInternal.throwIndexOutOfBounds("Index " + index + " out of bounds for length " + this.size);
    }
    E old = (E) this.elements[index];
    for (int i = index; i < this.size - 1; i++) {
      this.elements[i] = this.elements[i + 1];
    }
    this.size = this.size - 1;
    this.elements[this.size] = null;
    return old;
  }

  public boolean remove(Object o) {
    int idx = this.indexOf(o);
    if (idx < 0) {
      return false;
    }
    this.remove(idx);
    return true;
  }

  public int size() {
    return this.size;
  }

  public boolean isEmpty() {
    return this.size == 0;
  }

  public boolean contains(Object o) {
    return this.indexOf(o) >= 0;
  }

  public int indexOf(Object o) {
    if (o == null) {
      for (int i = 0; i < this.size; i++) {
        if (this.elements[i] == null) {
          return i;
        }
      }
    } else {
      for (int i = 0; i < this.size; i++) {
        if (o.equals(this.elements[i])) {
          return i;
        }
      }
    }
    return -1;
  }

  public void clear() {
    for (int i = 0; i < this.size; i++) {
      this.elements[i] = null;
    }
    this.size = 0;
  }

  public boolean equals(Object o) {
    if (o == this) {
      return true;
    }
    if (!(o instanceof ArrayList)) {
      return false;
    }
    ArrayList other = (ArrayList) o;
    if (other.size != this.size) {
      return false;
    }
    for (int i = 0; i < this.size; i++) {
      Object a = this.elements[i];
      Object b = other.elements[i];
      if (a == null ? b != null : !a.equals(b)) {
        return false;
      }
    }
    return true;
  }

  public int hashCode() {
    int h = 1;
    for (int i = 0; i < this.size; i++) {
      Object elem = this.elements[i];
      h = 31 * h + (elem == null ? 0 : elem.hashCode());
    }
    return h;
  }

  // Used by String.join(delimiter, list).
  public String[] $toStringArray() {
    String[] result = new String[this.size];
    for (int i = 0; i < this.size; i++) {
      result[i] = (String) this.elements[i];
    }
    return result;
  }

  public String toString() {
    if (this.size == 0) {
      return "[]";
    }
    String result = "[";
    for (int i = 0; i < this.size; i++) {
      if (i > 0) {
        result = result + ", ";
      }
      Object elem = this.elements[i];
      result = result + (elem == this ? "(this Collection)" : elem == null ? "null" : elem.toString());
    }
    return result + "]";
  }
}
`;

export const Q2_HASH_MAP_SOURCE = `public class HashMap<K, V> {
  private static class MapEntry<K, V> {
    K key;
    V value;
    int hash;
    MapEntry<K, V> next;

    MapEntry(K key, V value, int hash, MapEntry<K, V> next) {
      this.key = key;
      this.value = value;
      this.hash = hash;
      this.next = next;
    }
  }

  private Object[] buckets;
  private int size;
  private int threshold;

  public HashMap() {
    this.buckets = new Object[16];
    this.size = 0;
    this.threshold = 12;
  }

  private int computeHash(Object key) {
    if (key == null) {
      return 0;
    }
    int h = key.hashCode();
    return h ^ (h >>> 16);
  }

  // Asks the given key, not the stored one, as in Java.
  private boolean keysEqual(Object a, Object b) {
    if (a == b) {
      return true;
    }
    if (a == null || b == null) {
      return false;
    }
    return b.equals(a);
  }

  private void resize() {
    int newCap = this.buckets.length * 2;
    Object[] newBuckets = new Object[newCap];
    Object[] tails = new Object[newCap];
    int mask = newCap - 1;
    for (int i = 0; i < this.buckets.length; i++) {
      MapEntry<K, V> cur = (MapEntry<K, V>) this.buckets[i];
      while (cur != null) {
        MapEntry<K, V> next = cur.next;
        int idx = cur.hash & mask;
        cur.next = null;
        if (tails[idx] == null) {
          newBuckets[idx] = cur;
        } else {
          ((MapEntry<K, V>) tails[idx]).next = cur;
        }
        tails[idx] = cur;
        cur = next;
      }
    }
    this.buckets = newBuckets;
    this.threshold = (newCap * 3) / 4;
  }

  public V put(K key, V value) {
    int h = this.computeHash(key);
    int idx = h & (this.buckets.length - 1);
    MapEntry<K, V> last = null;
    MapEntry<K, V> cur = (MapEntry<K, V>) this.buckets[idx];
    while (cur != null) {
      if (cur.hash == h && this.keysEqual(cur.key, key)) {
        V old = cur.value;
        cur.value = value;
        return old;
      }
      last = cur;
      cur = cur.next;
    }
    MapEntry<K, V> entry = new MapEntry<K, V>(key, value, h, null);
    if (last == null) {
      this.buckets[idx] = entry;
    } else {
      last.next = entry;
    }
    this.size = this.size + 1;
    if (this.size > this.threshold) {
      this.resize();
    }
    return null;
  }

  public V get(Object key) {
    int h = this.computeHash(key);
    int idx = h & (this.buckets.length - 1);
    MapEntry<K, V> cur = (MapEntry<K, V>) this.buckets[idx];
    while (cur != null) {
      if (cur.hash == h && this.keysEqual(cur.key, key)) {
        return cur.value;
      }
      cur = cur.next;
    }
    return null;
  }

  public V getOrDefault(Object key, V defaultValue) {
    int h = this.computeHash(key);
    int idx = h & (this.buckets.length - 1);
    MapEntry<K, V> cur = (MapEntry<K, V>) this.buckets[idx];
    while (cur != null) {
      if (cur.hash == h && this.keysEqual(cur.key, key)) {
        return cur.value;
      }
      cur = cur.next;
    }
    return defaultValue;
  }

  public boolean containsKey(Object key) {
    int h = this.computeHash(key);
    int idx = h & (this.buckets.length - 1);
    MapEntry<K, V> cur = (MapEntry<K, V>) this.buckets[idx];
    while (cur != null) {
      if (cur.hash == h && this.keysEqual(cur.key, key)) {
        return true;
      }
      cur = cur.next;
    }
    return false;
  }

  public V remove(Object key) {
    int h = this.computeHash(key);
    int idx = h & (this.buckets.length - 1);
    MapEntry<K, V> prev = null;
    MapEntry<K, V> cur = (MapEntry<K, V>) this.buckets[idx];
    while (cur != null) {
      if (cur.hash == h && this.keysEqual(cur.key, key)) {
        if (prev == null) {
          this.buckets[idx] = cur.next;
        } else {
          prev.next = cur.next;
        }
        this.size = this.size - 1;
        return cur.value;
      }
      prev = cur;
      cur = cur.next;
    }
    return null;
  }

  public int size() {
    return this.size;
  }

  public boolean isEmpty() {
    return this.size == 0;
  }

  public void clear() {
    for (int i = 0; i < this.buckets.length; i++) {
      this.buckets[i] = null;
    }
    this.size = 0;
  }

  public ArrayList<K> keys() {
    ArrayList<K> result = new ArrayList<K>(this.size);
    for (int i = 0; i < this.buckets.length; i++) {
      MapEntry<K, V> cur = (MapEntry<K, V>) this.buckets[i];
      while (cur != null) {
        result.add(cur.key);
        cur = cur.next;
      }
    }
    return result;
  }

  public boolean equals(Object o) {
    if (o == this) {
      return true;
    }
    if (!(o instanceof HashMap)) {
      return false;
    }
    HashMap other = (HashMap) o;
    if (other.size != this.size) {
      return false;
    }
    for (int i = 0; i < this.buckets.length; i++) {
      MapEntry<K, V> cur = (MapEntry<K, V>) this.buckets[i];
      while (cur != null) {
        Object value = other.get(cur.key);
        if (cur.value == null ? value != null || !other.containsKey(cur.key) : !cur.value.equals(value)) {
          return false;
        }
        cur = cur.next;
      }
    }
    return true;
  }

  public int hashCode() {
    int h = 0;
    for (int i = 0; i < this.buckets.length; i++) {
      MapEntry<K, V> cur = (MapEntry<K, V>) this.buckets[i];
      while (cur != null) {
        int keyHash = cur.key == null ? 0 : cur.key.hashCode();
        h = h + (keyHash ^ (cur.value == null ? 0 : cur.value.hashCode()));
        cur = cur.next;
      }
    }
    return h;
  }

  public String toString() {
    if (this.size == 0) {
      return "{}";
    }
    String result = "{";
    boolean first = true;
    for (int i = 0; i < this.buckets.length; i++) {
      MapEntry<K, V> cur = (MapEntry<K, V>) this.buckets[i];
      while (cur != null) {
        if (!first) {
          result = result + ", ";
        }
        String kStr = cur.key == this ? "(this Map)" : cur.key == null ? "null" : cur.key.toString();
        String vStr = cur.value == this ? "(this Map)" : cur.value == null ? "null" : cur.value.toString();
        result = result + kStr + "=" + vStr;
        first = false;
        cur = cur.next;
      }
    }
    return result + "}";
  }
}
`;

export const Q2_STRING_BUILDER_SOURCE = `public class StringBuilder {
  private char[] buf;
  private int count;

  public StringBuilder() {
    this.buf = new char[16];
    this.count = 0;
  }

  public StringBuilder(String initial) {
    int len = initial.length();
    this.buf = new char[len + 16];
    for (int i = 0; i < len; i++) {
      this.buf[i] = initial.charAt(i);
    }
    this.count = len;
  }

  private void ensureCapacity(int minCapacity) {
    if (minCapacity <= this.buf.length) {
      return;
    }
    int newCap = this.buf.length * 2 + 2;
    if (newCap < minCapacity) {
      newCap = minCapacity;
    }
    char[] next = new char[newCap];
    for (int i = 0; i < this.count; i++) {
      next[i] = this.buf[i];
    }
    this.buf = next;
  }

  public StringBuilder append(String s) {
    String text = s == null ? "null" : s;
    int len = text.length();
    this.ensureCapacity(this.count + len);
    for (int i = 0; i < len; i++) {
      this.buf[this.count + i] = text.charAt(i);
    }
    this.count = this.count + len;
    return this;
  }

  public StringBuilder append(int v) {
    return this.append("" + v);
  }

  public StringBuilder append(long v) {
    return this.append("" + v);
  }

  public StringBuilder append(double v) {
    return this.append("" + v);
  }

  public StringBuilder append(boolean v) {
    return this.append(v ? "true" : "false");
  }

  public StringBuilder append(char c) {
    this.ensureCapacity(this.count + 1);
    this.buf[this.count] = c;
    this.count = this.count + 1;
    return this;
  }

  public StringBuilder append(Object o) {
    return this.append(o == null ? "null" : o.toString());
  }

  public int length() {
    return this.count;
  }

  public char charAt(int i) {
    if (i < 0 || i >= this.count) {
      OideInternal.throwStringIndexOutOfBounds("Index " + i + " out of bounds for length " + this.count);
    }
    return this.buf[i];
  }

  public StringBuilder reverse() {
    int lo = 0;
    int hi = this.count - 1;
    while (lo < hi) {
      char tmp = this.buf[lo];
      this.buf[lo] = this.buf[hi];
      this.buf[hi] = tmp;
      lo = lo + 1;
      hi = hi - 1;
    }
    return this;
  }

  public StringBuilder delete(int start, int end) {
    int actualEnd = end > this.count ? this.count : end;
    if (start < 0 || start > this.count || start > actualEnd) {
      OideInternal.throwStringIndexOutOfBounds(
        "Range [" + start + ", " + actualEnd + ") out of bounds for length " + this.count
      );
    }
    int len = actualEnd - start;
    if (len > 0) {
      for (int i = actualEnd; i < this.count; i++) {
        this.buf[i - len] = this.buf[i];
      }
      this.count = this.count - len;
    }
    return this;
  }

  public StringBuilder insert(int offset, String s) {
    if (offset < 0 || offset > this.count) {
      OideInternal.throwStringIndexOutOfBounds(
        "Range [" + offset + ", " + this.count + ") out of bounds for length " + this.count
      );
    }
    String text = s == null ? "null" : s;
    int len = text.length();
    if (len == 0) {
      return this;
    }
    this.ensureCapacity(this.count + len);
    for (int i = this.count - 1; i >= offset; i--) {
      this.buf[i + len] = this.buf[i];
    }
    for (int i = 0; i < len; i++) {
      this.buf[offset + i] = text.charAt(i);
    }
    this.count = this.count + len;
    return this;
  }

  public String toString() {
    String result = "";
    for (int i = 0; i < this.count; i++) {
      result = result + this.buf[i];
    }
    return result;
  }
}
`;

export interface Q2StdlibModule {
  readonly className: string;
  readonly fileName: string;
  readonly source: string;
}

export const Q2_STDLIB_MODULES: readonly Q2StdlibModule[] = [
  { className: "ArrayList", fileName: "ArrayList.java", source: Q2_ARRAY_LIST_SOURCE },
  { className: "HashMap", fileName: "HashMap.java", source: Q2_HASH_MAP_SOURCE },
  { className: "StringBuilder", fileName: "StringBuilder.java", source: Q2_STRING_BUILDER_SOURCE },
];

/**
 * Returns `SourceFileInput[]` for Q2 standard classes (`ArrayList`, `HashMap`, `StringBuilder`),
 * automatically omitting any class that the user already declared in `userFiles`.
 */
export function getQ2StdlibSources(
  userFiles: readonly SourceFileInput[] = [],
): readonly SourceFileInput[] {
  const userDeclaredNames = extractDeclaredTypeNames(userFiles);
  return Q2_STDLIB_MODULES.filter((mod) => {
    if (userDeclaredNames.has(mod.className)) return false;
    // `HashMap.keys()` depends on stdlib `ArrayList<K>`, so omit `HashMap` if the user replaced `ArrayList`.
    if (mod.className === "HashMap" && userDeclaredNames.has("ArrayList")) return false;
    return true;
  }).map((mod) => ({
    uri: `stdlib:///q2/${mod.fileName}`,
    source: mod.source,
  }));
}
