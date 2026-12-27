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

import { usesFunctions, withLibraryInterfaces, type SourceFileInput } from "../semantics/index.js";
import { extractDeclaredTypeNames } from "./source-scan.js";

/** Methods of `ArrayList` that take functions. */
const ARRAY_LIST_FUNCTIONS = `  public void forEach(Consumer<? super E> action) {
    OideInternal.requireNonNull(action);
    int expectedModCount = this.$modCount;
    Object[] es = this.elements;
    int size = this.size;
    for (int i = 0; this.$modCount == expectedModCount && i < size; i++) {
      action.accept((E) es[i]);
    }
    if (this.$modCount != expectedModCount) {
      OideInternal.throwConcurrentModification();
    }
  }

  // Asks for all elements first and removes afterwards.
  public boolean removeIf(Predicate<? super E> filter) {
    OideInternal.requireNonNull(filter);
    int expectedModCount = this.$modCount;
    Object[] es = this.elements;
    int size = this.size;
    $Removed first = null;
    $Removed last = null;
    for (int i = 0; i < size; i++) {
      if (filter.test((E) es[i])) {
        $Removed found = new $Removed(i);
        if (last == null) {
          first = found;
        } else {
          last.next = found;
        }
        last = found;
      }
    }
    if (this.$modCount != expectedModCount) {
      OideInternal.throwConcurrentModification();
    }
    if (first == null) {
      return false;
    }
    this.$modCount++;
    int kept = first.index;
    for (int i = kept; i < size; i++) {
      if (first != null && first.index == i) {
        first = first.next;
      } else {
        es[kept] = es[i];
        kept = kept + 1;
      }
    }
    for (int i = kept; i < size; i++) {
      es[i] = null;
    }
    this.size = kept;
    return true;
  }

  private static class $Removed {
    final int index;
    $Removed next;

    $Removed(int index) {
      this.index = index;
    }
  }

  public void replaceAll(UnaryOperator<E> operator) {
    OideInternal.requireNonNull(operator);
    int expectedModCount = this.$modCount;
    Object[] es = this.elements;
    int size = this.size;
    for (int i = 0; this.$modCount == expectedModCount && i < size; i++) {
      es[i] = operator.apply((E) es[i]);
    }
    if (this.$modCount != expectedModCount) {
      OideInternal.throwConcurrentModification();
    }
    this.$modCount++;
  }

`;

/** `null` as comparator stands for the natural order. */
const ARRAY_LIST_SORT = `  public void sort(Comparator<? super E> c) {
    int expectedModCount = this.$modCount;
    new $Sorter(this.elements, (Comparator<Object>) c).sort(this.size);
    if (this.$modCount != expectedModCount) {
      OideInternal.throwConcurrentModification();
    }
    this.$modCount++;
  }

  // Merge sort that uses ascending and descending stretches ("Timsort"), written from the
  // description by Tim Peters. It asks the comparator the same questions in the same order as Java.
  private static class $Sorter {
    private final Object[] a;
    private final Comparator<Object> c;
    // Sorted stretches that still have to be merged.
    private int[] runBase;
    private int[] runLen;
    private int runs;
    private int minGallop = 7;

    $Sorter(Object[] a, Comparator<Object> c) {
      this.a = a;
      this.c = c;
    }

    private int compare(Object x, Object y) {
      return this.c == null ? ((Comparable) x).compareTo(y) : this.c.compare(x, y);
    }

    void sort(int size) {
      if (size < 2) {
        return;
      }
      int minRun = size;
      int rest = 0;
      while (minRun >= 32) {
        rest = rest | (minRun & 1);
        minRun = minRun >> 1;
      }
      minRun = minRun + rest;
      if (size >= 32) {
        this.runBase = new int[50];
        this.runLen = new int[50];
      }
      int lo = 0;
      while (lo < size) {
        int length = this.findRun(lo, size);
        if (length < minRun) {
          int wanted = size - lo < minRun ? size - lo : minRun;
          this.insertInto(lo, lo + length, lo + wanted);
          length = wanted;
        }
        if (length == size) {
          return;
        }
        this.runBase[this.runs] = lo;
        this.runLen[this.runs] = length;
        this.runs = this.runs + 1;
        this.keepBalance();
        lo = lo + length;
      }
      while (this.runs > 1) {
        int n = this.runs - 2;
        this.mergeAt(n > 0 && this.runLen[n - 1] < this.runLen[n + 1] ? n - 1 : n);
      }
    }

    // Length of the ascending or strictly descending stretch at lo; the latter is turned around.
    private int findRun(int lo, int hi) {
      Object[] a = this.a;
      Comparator<Object> c = this.c;
      int runHi = lo + 1;
      if (runHi == hi) {
        return 1;
      }
      boolean isDescending = (c == null ? ((Comparable) a[runHi]).compareTo(a[lo]) : c.compare(a[runHi], a[lo])) < 0;
      runHi = runHi + 1;
      while (runHi < hi
        && (c == null ? ((Comparable) a[runHi]).compareTo(a[runHi - 1]) : c.compare(a[runHi], a[runHi - 1])) < 0 == isDescending) {
        runHi = runHi + 1;
      }
      if (isDescending) {
        int left = lo;
        int right = runHi - 1;
        while (left < right) {
          Object swapped = a[left];
          a[left] = a[right];
          a[right] = swapped;
          left = left + 1;
          right = right - 1;
        }
      }
      return runHi - lo;
    }

    // Inserts the elements from start on into the sorted stretch before them.
    private void insertInto(int lo, int start, int hi) {
      Object[] a = this.a;
      Comparator<Object> c = this.c;
      for (int next = start; next < hi; next++) {
        Object pivot = a[next];
        int left = lo;
        int right = next;
        while (left < right) {
          int mid = (left + right) >>> 1;
          if ((c == null ? ((Comparable) pivot).compareTo(a[mid]) : c.compare(pivot, a[mid])) < 0) {
            right = mid;
          } else {
            left = mid + 1;
          }
        }
        for (int i = next; i > left; i--) {
          a[i] = a[i - 1];
        }
        a[left] = pivot;
      }
    }

    private void keepBalance() {
      int[] len = this.runLen;
      while (this.runs > 1) {
        int n = this.runs - 2;
        if ((n > 0 && len[n - 1] <= len[n] + len[n + 1]) || (n > 1 && len[n - 2] <= len[n - 1] + len[n])) {
          if (len[n - 1] < len[n + 1]) {
            n = n - 1;
          }
        } else if (len[n] > len[n + 1]) {
          return;
        }
        this.mergeAt(n);
      }
    }

    private void mergeAt(int i) {
      Object[] a = this.a;
      int base1 = this.runBase[i];
      int len1 = this.runLen[i];
      int base2 = this.runBase[i + 1];
      int len2 = this.runLen[i + 1];
      this.runLen[i] = len1 + len2;
      if (i == this.runs - 3) {
        this.runBase[i + 1] = this.runBase[i + 2];
        this.runLen[i + 1] = this.runLen[i + 2];
      }
      this.runs = this.runs - 1;
      int skipped = this.gallop(a[base2], a, base1, len1, 0, true);
      base1 = base1 + skipped;
      len1 = len1 - skipped;
      if (len1 == 0) {
        return;
      }
      len2 = this.gallop(a[base1 + len1 - 1], a, base2, len2, len2 - 1, false);
      if (len2 == 0) {
        return;
      }
      if (len1 <= len2) {
        this.mergeLow(base1, len1, base2, len2);
      } else {
        this.mergeHigh(base1, len1, base2, len2);
      }
    }

    // Whether key belongs behind x. isRight: also if both are equal.
    private boolean isBehind(Object key, Object x, boolean isRight) {
      return isRight ? this.compare(key, x) >= 0 : this.compare(key, x) > 0;
    }

    // Number of elements in the sorted stretch that stay before key, searched in growing steps from hint on.
    private int gallop(Object key, Object[] a, int base, int len, int hint, boolean isRight) {
      int lastOfs = 0;
      int ofs = 1;
      int from;
      int to;
      if (this.isBehind(key, a[base + hint], isRight)) {
        int maxOfs = len - hint;
        while (ofs < maxOfs && this.isBehind(key, a[base + hint + ofs], isRight)) {
          lastOfs = ofs;
          ofs = (ofs << 1) + 1;
        }
        from = hint + lastOfs + 1;
        to = hint + (ofs < maxOfs ? ofs : maxOfs);
      } else {
        int maxOfs = hint + 1;
        while (ofs < maxOfs && !this.isBehind(key, a[base + hint - ofs], isRight)) {
          lastOfs = ofs;
          ofs = (ofs << 1) + 1;
        }
        from = hint - (ofs < maxOfs ? ofs : maxOfs) + 1;
        to = hint - lastOfs;
      }
      while (from < to) {
        int mid = from + ((to - from) >>> 1);
        if (this.isBehind(key, a[base + mid], isRight)) {
          from = mid + 1;
        } else {
          to = mid;
        }
      }
      return to;
    }

    private void copy(Object[] source, int from, Object[] target, int to, int count) {
      if (from < to) {
        for (int i = count - 1; i >= 0; i--) {
          target[to + i] = source[from + i];
        }
      } else {
        for (int i = 0; i < count; i++) {
          target[to + i] = source[from + i];
        }
      }
    }

    // Merges from the left. The first element of the second stretch is the smallest of all,
    // the last one of the first stretch the largest.
    private void mergeLow(int base1, int len1, int base2, int len2) {
      Object[] a = this.a;
      Object[] tmp = new Object[len1];
      this.copy(a, base1, tmp, 0, len1);
      int next1 = 0;
      int next2 = base2;
      int dest = base1;
      a[dest] = a[next2];
      dest = dest + 1;
      next2 = next2 + 1;
      len2 = len2 - 1;
      boolean isDone = len2 == 0 || len1 == 1;
      while (!isDone) {
        int count1 = 0;
        int count2 = 0;
        while (!isDone && (count1 | count2) < this.minGallop) {
          if (this.compare(a[next2], tmp[next1]) < 0) {
            a[dest] = a[next2];
            next2 = next2 + 1;
            len2 = len2 - 1;
            count2 = count2 + 1;
            count1 = 0;
            isDone = len2 == 0;
          } else {
            a[dest] = tmp[next1];
            next1 = next1 + 1;
            len1 = len1 - 1;
            count1 = count1 + 1;
            count2 = 0;
            isDone = len1 == 1;
          }
          dest = dest + 1;
        }
        boolean isWorthIt = true;
        while (!isDone && isWorthIt) {
          count1 = this.gallop(a[next2], tmp, next1, len1, 0, true);
          this.copy(tmp, next1, a, dest, count1);
          dest = dest + count1;
          next1 = next1 + count1;
          len1 = len1 - count1;
          if (len1 <= 1) {
            isDone = true;
            break;
          }
          a[dest] = a[next2];
          dest = dest + 1;
          next2 = next2 + 1;
          len2 = len2 - 1;
          if (len2 == 0) {
            isDone = true;
            break;
          }
          count2 = this.gallop(tmp[next1], a, next2, len2, 0, false);
          this.copy(a, next2, a, dest, count2);
          dest = dest + count2;
          next2 = next2 + count2;
          len2 = len2 - count2;
          if (len2 == 0) {
            isDone = true;
            break;
          }
          a[dest] = tmp[next1];
          dest = dest + 1;
          next1 = next1 + 1;
          len1 = len1 - 1;
          if (len1 == 1) {
            isDone = true;
            break;
          }
          this.minGallop = this.minGallop - 1;
          isWorthIt = count1 >= 7 || count2 >= 7;
        }
        if (!isDone) {
          this.minGallop = (this.minGallop < 0 ? 0 : this.minGallop) + 2;
        }
      }
      if (this.minGallop < 1) {
        this.minGallop = 1;
      }
      if (len1 == 1) {
        this.copy(a, next2, a, dest, len2);
        a[dest + len2] = tmp[next1];
      } else if (len1 == 0) {
        OideInternal.throwIllegalArgument("Comparison method violates its general contract!");
      } else {
        this.copy(tmp, next1, a, dest, len1);
      }
    }

    // The same from the right.
    private void mergeHigh(int base1, int len1, int base2, int len2) {
      Object[] a = this.a;
      Object[] tmp = new Object[len2];
      this.copy(a, base2, tmp, 0, len2);
      int next1 = base1 + len1 - 1;
      int next2 = len2 - 1;
      int dest = base2 + len2 - 1;
      a[dest] = a[next1];
      dest = dest - 1;
      next1 = next1 - 1;
      len1 = len1 - 1;
      boolean isDone = len1 == 0 || len2 == 1;
      while (!isDone) {
        int count1 = 0;
        int count2 = 0;
        while (!isDone && (count1 | count2) < this.minGallop) {
          if (this.compare(tmp[next2], a[next1]) < 0) {
            a[dest] = a[next1];
            next1 = next1 - 1;
            len1 = len1 - 1;
            count1 = count1 + 1;
            count2 = 0;
            isDone = len1 == 0;
          } else {
            a[dest] = tmp[next2];
            next2 = next2 - 1;
            len2 = len2 - 1;
            count2 = count2 + 1;
            count1 = 0;
            isDone = len2 == 1;
          }
          dest = dest - 1;
        }
        boolean isWorthIt = true;
        while (!isDone && isWorthIt) {
          count1 = len1 - this.gallop(tmp[next2], a, base1, len1, len1 - 1, true);
          dest = dest - count1;
          next1 = next1 - count1;
          len1 = len1 - count1;
          this.copy(a, next1 + 1, a, dest + 1, count1);
          if (len1 == 0) {
            isDone = true;
            break;
          }
          a[dest] = tmp[next2];
          dest = dest - 1;
          next2 = next2 - 1;
          len2 = len2 - 1;
          if (len2 == 1) {
            isDone = true;
            break;
          }
          count2 = len2 - this.gallop(a[next1], tmp, 0, len2, len2 - 1, false);
          dest = dest - count2;
          next2 = next2 - count2;
          len2 = len2 - count2;
          this.copy(tmp, next2 + 1, a, dest + 1, count2);
          if (len2 <= 1) {
            isDone = true;
            break;
          }
          a[dest] = a[next1];
          dest = dest - 1;
          next1 = next1 - 1;
          len1 = len1 - 1;
          if (len1 == 0) {
            isDone = true;
            break;
          }
          this.minGallop = this.minGallop - 1;
          isWorthIt = count1 >= 7 || count2 >= 7;
        }
        if (!isDone) {
          this.minGallop = (this.minGallop < 0 ? 0 : this.minGallop) + 2;
        }
      }
      if (this.minGallop < 1) {
        this.minGallop = 1;
      }
      if (len2 == 1) {
        dest = dest - len1;
        next1 = next1 - len1;
        this.copy(a, next1 + 1, a, dest + 1, len1);
        a[dest] = tmp[next2];
      } else if (len2 == 0) {
        OideInternal.throwIllegalArgument("Comparison method violates its general contract!");
      } else {
        this.copy(tmp, 0, a, dest - (len2 - 1), len2);
      }
    }
  }

`;

export const Q2_ARRAY_LIST_SOURCE = `public class ArrayList<E> implements Collection<E> {
  private Object[] elements;
  private int size;
  // Counts additions and removals, so that an iterator notices them.
  private int $modCount;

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
    this.$modCount++;
    this.ensureCapacity(this.size + 1);
    this.elements[this.size] = e;
    this.size = this.size + 1;
    return true;
  }

  public void add(int index, E element) {
    if (index < 0 || index > this.size) {
      OideInternal.throwIndexOutOfBounds("Index: " + index + ", Size: " + this.size);
    }
    this.$modCount++;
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
    this.$modCount++;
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
    this.$modCount++;
    for (int i = 0; i < this.size; i++) {
      this.elements[i] = null;
    }
    this.size = 0;
  }

${ARRAY_LIST_FUNCTIONS}${ARRAY_LIST_SORT}  public Iterator<E> iterator() {
    return new $ArrayListIterator<E>(this);
  }

  // Reads the list on every step, so that changes through the list itself are noticed as in Java.
  private static class $ArrayListIterator<E> implements Iterator<E> {
    private final ArrayList<E> list;
    private int cursor;
    private int last = -1;
    private int expectedModCount;

    $ArrayListIterator(ArrayList<E> list) {
      this.list = list;
      this.expectedModCount = list.$modCount;
    }

    public boolean hasNext() {
      return this.cursor != this.list.size;
    }

    public E next() {
      if (this.list.$modCount != this.expectedModCount) {
        OideInternal.throwConcurrentModification();
      }
      if (this.cursor >= this.list.size) {
        OideInternal.throwNoSuchElement();
      }
      this.last = this.cursor;
      this.cursor = this.cursor + 1;
      return (E) this.list.elements[this.last];
    }

    public void remove() {
      if (this.last < 0) {
        OideInternal.throwIllegalState();
      }
      if (this.list.$modCount != this.expectedModCount) {
        OideInternal.throwConcurrentModification();
      }
      this.list.remove(this.last);
      this.cursor = this.last;
      this.last = -1;
      this.expectedModCount = this.list.$modCount;
    }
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

/** `forEach` of the views of a map: unlike a loop, it notices changes at the end. */
const MAP_VIEW_FUNCTIONS = {
  keys: `
    public void forEach(Consumer<? super K> action) {
      OideInternal.requireNonNull(action);
      this.map.forEach((key, value) -> action.accept(key));
    }
`,
  values: `
    public void forEach(Consumer<? super V> action) {
      OideInternal.requireNonNull(action);
      this.map.forEach((key, value) -> action.accept(value));
    }
`,
  entries: `
    public void forEach(Consumer<? super Entry<K, V>> action) {
      OideInternal.requireNonNull(action);
      int expectedModCount = this.map.$modCount;
      Object[] buckets = this.map.buckets;
      for (int i = 0; i < buckets.length; i++) {
        $MapNode<K, V> cur = ($MapNode<K, V>) buckets[i];
        while (cur != null) {
          action.accept(cur);
          cur = cur.next;
        }
      }
      this.map.checkModCount(expectedModCount);
    }
`,
} as const;

/** `keySet()`, `values()` and `entrySet()` of `HashMap`. */
const HASH_MAP_VIEWS = `  // The same objects on every call, as in Java.
  private $KeySet<K, V> $keySet;
  private $Values<K, V> $values;
  private $EntrySet<K, V> $entrySet;

  public Set<K> keySet() {
    if (this.$keySet == null) {
      this.$keySet = new $KeySet<K, V>(this);
    }
    return this.$keySet;
  }

  public Collection<V> values() {
    if (this.$values == null) {
      this.$values = new $Values<K, V>(this);
    }
    return this.$values;
  }

  public Set<Entry<K, V>> entrySet() {
    if (this.$entrySet == null) {
      this.$entrySet = new $EntrySet<K, V>(this);
    }
    return this.$entrySet;
  }

  // Walks through the entries in the order of the buckets.
  private static class $MapIterator<K, V> {
    private final HashMap<K, V> map;
    private int bucket;
    private $MapNode<K, V> upcoming;
    private $MapNode<K, V> last;
    private int expectedModCount;

    $MapIterator(HashMap<K, V> map) {
      this.map = map;
      this.expectedModCount = map.$modCount;
      this.findUpcoming();
    }

    private void findUpcoming() {
      Object[] buckets = this.map.buckets;
      while (this.upcoming == null && this.bucket < buckets.length) {
        this.upcoming = ($MapNode<K, V>) buckets[this.bucket];
        this.bucket = this.bucket + 1;
      }
    }

    public boolean hasNext() {
      return this.upcoming != null;
    }

    $MapNode<K, V> nextEntry() {
      if (this.map.$modCount != this.expectedModCount) {
        OideInternal.throwConcurrentModification();
      }
      if (this.upcoming == null) {
        OideInternal.throwNoSuchElement();
      }
      this.last = this.upcoming;
      this.upcoming = this.last.next;
      this.findUpcoming();
      return this.last;
    }

    public void remove() {
      if (this.last == null) {
        OideInternal.throwIllegalState();
      }
      if (this.map.$modCount != this.expectedModCount) {
        OideInternal.throwConcurrentModification();
      }
      this.map.remove(this.last.key);
      this.last = null;
      this.expectedModCount = this.map.$modCount;
    }
  }

  private static class $KeyIterator<K, V> extends $MapIterator<K, V> implements Iterator<K> {
    $KeyIterator(HashMap<K, V> map) {
      super(map);
    }

    public K next() {
      return this.nextEntry().key;
    }
  }

  private static class $ValueIterator<K, V> extends $MapIterator<K, V> implements Iterator<V> {
    $ValueIterator(HashMap<K, V> map) {
      super(map);
    }

    public V next() {
      return this.nextEntry().value;
    }
  }

  private static class $EntryIterator<K, V> extends $MapIterator<K, V> implements Iterator<Entry<K, V>> {
    $EntryIterator(HashMap<K, V> map) {
      super(map);
    }

    public Entry<K, V> next() {
      return this.nextEntry();
    }
  }

  // What keySet(), values() and entrySet() have in common: they show the map itself, not a copy.
  private abstract static class $MapView<E> implements Collection<E> {
    public abstract Iterator<E> iterator();

    public abstract int size();

    public abstract void clear();

    public boolean isEmpty() {
      return this.size() == 0;
    }

    public boolean add(E element) {
      OideInternal.throwUnsupportedOperation(null);
      return false;
    }

    public boolean remove(Object o) {
      Iterator<E> it = this.iterator();
      while (it.hasNext()) {
        E element = it.next();
        if (o == null ? element == null : o.equals(element)) {
          it.remove();
          return true;
        }
      }
      return false;
    }

    public String toString() {
      String result = "[";
      Iterator<E> it = this.iterator();
      while (it.hasNext()) {
        Object element = it.next();
        result = result + (element == this ? "(this Collection)" : element);
        if (it.hasNext()) {
          result = result + ", ";
        }
      }
      return result + "]";
    }
  }

  private abstract static class $MapSet<E> extends $MapView<E> implements Set<E> {
    public boolean equals(Object o) {
      if (o == this) {
        return true;
      }
      if (!(o instanceof Set)) {
        return false;
      }
      Set other = (Set) o;
      if (other.size() != this.size()) {
        return false;
      }
      Iterator it = other.iterator();
      while (it.hasNext()) {
        if (!this.contains(it.next())) {
          return false;
        }
      }
      return true;
    }

    public int hashCode() {
      int h = 0;
      Iterator<E> it = this.iterator();
      while (it.hasNext()) {
        E element = it.next();
        h = h + (element == null ? 0 : element.hashCode());
      }
      return h;
    }
  }

  private static class $KeySet<K, V> extends $MapSet<K> {
    private final HashMap<K, V> map;

    $KeySet(HashMap<K, V> map) {
      this.map = map;
    }

    public int size() {
      return this.map.size;
    }

    public void clear() {
      this.map.clear();
    }

    public boolean contains(Object o) {
      return this.map.containsKey(o);
    }

    public boolean remove(Object o) {
      int before = this.map.size;
      this.map.remove(o);
      return this.map.size != before;
    }

    public Iterator<K> iterator() {
      return new $KeyIterator<K, V>(this.map);
    }
${MAP_VIEW_FUNCTIONS.keys}  }

  private static class $Values<K, V> extends $MapView<V> {
    private final HashMap<K, V> map;

    $Values(HashMap<K, V> map) {
      this.map = map;
    }

    public int size() {
      return this.map.size;
    }

    public void clear() {
      this.map.clear();
    }

    public boolean contains(Object o) {
      Iterator<V> it = this.iterator();
      while (it.hasNext()) {
        V value = it.next();
        if (o == null ? value == null : o == value || o.equals(value)) {
          return true;
        }
      }
      return false;
    }

    public Iterator<V> iterator() {
      return new $ValueIterator<K, V>(this.map);
    }
${MAP_VIEW_FUNCTIONS.values}  }

  private static class $EntrySet<K, V> extends $MapSet<Entry<K, V>> {
    private final HashMap<K, V> map;

    $EntrySet(HashMap<K, V> map) {
      this.map = map;
    }

    public int size() {
      return this.map.size;
    }

    public void clear() {
      this.map.clear();
    }

    public boolean contains(Object o) {
      if (!(o instanceof Entry)) {
        return false;
      }
      Entry entry = (Entry) o;
      Object key = entry.getKey();
      Object value = entry.getValue();
      if (!this.map.containsKey(key)) {
        return false;
      }
      Object own = this.map.get(key);
      return own == null ? value == null : own.equals(value);
    }

    public boolean remove(Object o) {
      if (!this.contains(o)) {
        return false;
      }
      this.map.remove(((Entry) o).getKey());
      return true;
    }

    public Iterator<Entry<K, V>> iterator() {
      return new $EntryIterator<K, V>(this.map);
    }
${MAP_VIEW_FUNCTIONS.entries}  }

`;

/** Methods of `HashMap` that take functions. */
const HASH_MAP_FUNCTIONS = `  // Notices changes at the end, as in Java.
  public void forEach(BiConsumer<? super K, ? super V> action) {
    OideInternal.requireNonNull(action);
    int expectedModCount = this.$modCount;
    Object[] buckets = this.buckets;
    for (int i = 0; i < buckets.length; i++) {
      $MapNode<K, V> cur = ($MapNode<K, V>) buckets[i];
      while (cur != null) {
        action.accept(cur.key, cur.value);
        cur = cur.next;
      }
    }
    this.checkModCount(expectedModCount);
  }

  public void replaceAll(BiFunction<? super K, ? super V, ? extends V> function) {
    OideInternal.requireNonNull(function);
    int expectedModCount = this.$modCount;
    Object[] buckets = this.buckets;
    for (int i = 0; i < buckets.length; i++) {
      $MapNode<K, V> cur = ($MapNode<K, V>) buckets[i];
      while (cur != null) {
        cur.value = function.apply(cur.key, cur.value);
        cur = cur.next;
      }
    }
    this.checkModCount(expectedModCount);
  }

  private void checkModCount(int expectedModCount) {
    if (this.$modCount != expectedModCount) {
      OideInternal.throwConcurrentModification();
    }
  }

  private $MapNode<K, V> findNode(Object key) {
    int h = this.computeHash(key);
    $MapNode<K, V> cur = ($MapNode<K, V>) this.buckets[h & (this.buckets.length - 1)];
    while (cur != null) {
      if (cur.hash == h && this.keysEqual(cur.key, key)) {
        return cur;
      }
      cur = cur.next;
    }
    return null;
  }

  public V computeIfAbsent(K key, Function<? super K, ? extends V> mappingFunction) {
    OideInternal.requireNonNull(mappingFunction);
    $MapNode<K, V> node = this.findNode(key);
    if (node != null && node.value != null) {
      return node.value;
    }
    int expectedModCount = this.$modCount;
    V value = mappingFunction.apply(key);
    this.checkModCount(expectedModCount);
    if (value != null) {
      this.put(key, value);
    }
    return value;
  }

  public V computeIfPresent(K key, BiFunction<? super K, ? super V, ? extends V> remappingFunction) {
    OideInternal.requireNonNull(remappingFunction);
    $MapNode<K, V> node = this.findNode(key);
    if (node == null || node.value == null) {
      return null;
    }
    return this.store(key, node, remappingFunction, node.value);
  }

  public V compute(K key, BiFunction<? super K, ? super V, ? extends V> remappingFunction) {
    OideInternal.requireNonNull(remappingFunction);
    $MapNode<K, V> node = this.findNode(key);
    return this.store(key, node, remappingFunction, node == null ? null : node.value);
  }

  // null as result of the function removes the entry.
  private V store(K key, $MapNode<K, V> node, BiFunction<? super K, ? super V, ? extends V> function, V old) {
    int expectedModCount = this.$modCount;
    V value = function.apply(key, old);
    this.checkModCount(expectedModCount);
    this.storeResult(key, node, value);
    return value;
  }

  private void storeResult(K key, $MapNode<K, V> node, V value) {
    if (node == null) {
      if (value != null) {
        this.put(key, value);
      }
    } else if (value == null) {
      this.remove(key);
    } else {
      node.value = value;
    }
  }

  public V merge(K key, V value, BiFunction<? super V, ? super V, ? extends V> remappingFunction) {
    OideInternal.requireNonNull(value);
    OideInternal.requireNonNull(remappingFunction);
    $MapNode<K, V> node = this.findNode(key);
    V result = value;
    if (node != null && node.value != null) {
      int expectedModCount = this.$modCount;
      result = remappingFunction.apply(node.value, value);
      this.checkModCount(expectedModCount);
    }
    this.storeResult(key, node, result);
    return result;
  }

`;

export const Q2_HASH_MAP_SOURCE = `public class HashMap<K, V> implements Map<K, V> {
  private static class $MapNode<K, V> implements Entry<K, V> {
    K key;
    V value;
    int hash;
    $MapNode<K, V> next;

    $MapNode(K key, V value, int hash, $MapNode<K, V> next) {
      this.key = key;
      this.value = value;
      this.hash = hash;
      this.next = next;
    }

    public K getKey() {
      return this.key;
    }

    public V getValue() {
      return this.value;
    }

    public V setValue(V value) {
      V old = this.value;
      this.value = value;
      return old;
    }

    public boolean equals(Object o) {
      if (!(o instanceof Entry)) {
        return false;
      }
      Entry other = (Entry) o;
      Object otherKey = other.getKey();
      Object otherValue = other.getValue();
      return (this.key == null ? otherKey == null : this.key.equals(otherKey))
        && (this.value == null ? otherValue == null : this.value.equals(otherValue));
    }

    public int hashCode() {
      return (this.key == null ? 0 : this.key.hashCode()) ^ (this.value == null ? 0 : this.value.hashCode());
    }

    public String toString() {
      return this.key + "=" + this.value;
    }
  }

  private Object[] buckets;
  private int size;
  private int threshold;
  // Counts additions and removals, so that an iterator notices them.
  private int $modCount;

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
      $MapNode<K, V> cur = ($MapNode<K, V>) this.buckets[i];
      while (cur != null) {
        $MapNode<K, V> next = cur.next;
        int idx = cur.hash & mask;
        cur.next = null;
        if (tails[idx] == null) {
          newBuckets[idx] = cur;
        } else {
          (($MapNode<K, V>) tails[idx]).next = cur;
        }
        tails[idx] = cur;
        cur = next;
      }
      // Whoever still walks through the old buckets finds nothing more, as in Java.
      this.buckets[i] = null;
    }
    this.buckets = newBuckets;
    this.threshold = (newCap * 3) / 4;
  }

  public V put(K key, V value) {
    int h = this.computeHash(key);
    int idx = h & (this.buckets.length - 1);
    $MapNode<K, V> last = null;
    $MapNode<K, V> cur = ($MapNode<K, V>) this.buckets[idx];
    while (cur != null) {
      if (cur.hash == h && this.keysEqual(cur.key, key)) {
        V old = cur.value;
        cur.value = value;
        return old;
      }
      last = cur;
      cur = cur.next;
    }
    this.$modCount++;
    $MapNode<K, V> entry = new $MapNode<K, V>(key, value, h, null);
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
    $MapNode<K, V> cur = ($MapNode<K, V>) this.buckets[idx];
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
    $MapNode<K, V> cur = ($MapNode<K, V>) this.buckets[idx];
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
    $MapNode<K, V> cur = ($MapNode<K, V>) this.buckets[idx];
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
    $MapNode<K, V> prev = null;
    $MapNode<K, V> cur = ($MapNode<K, V>) this.buckets[idx];
    while (cur != null) {
      if (cur.hash == h && this.keysEqual(cur.key, key)) {
        this.$modCount++;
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
    this.$modCount++;
    for (int i = 0; i < this.buckets.length; i++) {
      this.buckets[i] = null;
    }
    this.size = 0;
  }

${HASH_MAP_VIEWS}${HASH_MAP_FUNCTIONS}  public ArrayList<K> keys() {
    ArrayList<K> result = new ArrayList<K>(this.size);
    for (int i = 0; i < this.buckets.length; i++) {
      $MapNode<K, V> cur = ($MapNode<K, V>) this.buckets[i];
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
      $MapNode<K, V> cur = ($MapNode<K, V>) this.buckets[i];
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
      $MapNode<K, V> cur = ($MapNode<K, V>) this.buckets[i];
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
      $MapNode<K, V> cur = ($MapNode<K, V>) this.buckets[i];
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

function withoutParts(source: string, parts: readonly string[]): string {
  return parts.reduce((rest, part) => rest.replace(part, ""), source);
}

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
 * An own `Iterator` or `Entry` does not get in the way of the library's.
 */
export function getQ2StdlibSources(
  userFiles: readonly SourceFileInput[] = [],
): readonly SourceFileInput[] {
  const userDeclaredNames = extractDeclaredTypeNames(userFiles);
  // Most programs need no maps. Then the editor only has to know the class.
  const usesMaps = userFiles.some(({ source }) => source.includes("Map"));
  const hasFunctions = userFiles.some(({ source }) => usesFunctions(source));
  const sorts = userFiles.some(({ source }) => /\bsort\b/.test(source));
  const unused = [
    ...(usesMaps ? [] : [HASH_MAP_VIEWS, " implements Map<K, V>"]),
    ...(usesMaps && hasFunctions ? [] : [HASH_MAP_FUNCTIONS]),
    ...(hasFunctions ? [] : [ARRAY_LIST_FUNCTIONS, ...Object.values(MAP_VIEW_FUNCTIONS)]),
    ...(sorts ? [] : [ARRAY_LIST_SORT]),
  ];
  return Q2_STDLIB_MODULES.filter((mod) => {
    if (userDeclaredNames.has(mod.className)) return false;
    // `HashMap.keys()` depends on stdlib `ArrayList<K>`, so omit `HashMap` if the user replaced `ArrayList`.
    if (mod.className === "HashMap" && userDeclaredNames.has("ArrayList")) return false;
    return true;
  }).map((mod) => ({
    uri: `stdlib:///q2/${mod.fileName}`,
    source: withLibraryInterfaces(withoutParts(mod.source, unused), userDeclaredNames),
  }));
}
