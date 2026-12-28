import java.util.Iterator;
import java.util.NoSuchElementException;

class Knoten<T> {
  T wert;
  Knoten<T> next;
  Knoten(T w, Knoten<T> n) {
    wert = w;
    next = n;
  }
}
class Kette<T> implements Iterable<T> {
  Knoten<T> kopf;
  void vorn(T t) { kopf = new Knoten<>(t, kopf); }
  public Iterator<T> iterator() { return new KIter<>(kopf); }
}
class KIter<T> implements Iterator<T> {
  Knoten<T> k;
  KIter(Knoten<T> k) { this.k = k; }
  public boolean hasNext() { return k != null; }
  public T next() {
    if (k == null) throw new NoSuchElementException("Ende");
    T w = k.wert;
    k = k.next;
    return w;
  }
}
class Bereich implements Iterable<Integer>, Iterator<Integer> {
  int a, b;
  Bereich(int a, int b) {
    this.a = a;
    this.b = b;
  }
  public Iterator<Integer> iterator() { return this; }
  public boolean hasNext() { return a < b; }
  public Integer next() { return a++; }
}
public class Main {
  public static void main(String[] args) {
    Kette<String> k = new Kette<>();
    k.vorn("a");
    k.vorn("b");
    for (String s : k) System.out.print(s);
    System.out.println();
    for (int i : new Bereich(1, 4)) System.out.print(i);
    for (var i : new Bereich(1, 4)) System.out.print(i.compareTo(2));
    System.out.println();
    Iterable<String> it = k;
    for (Object o : it) System.out.print(o);
    try { k.iterator().remove(); } catch (UnsupportedOperationException e) { System.out.println(e); }
    Iterator<String> i = k.iterator();
    i.next();
    i.next();
    try { i.next(); } catch (NoSuchElementException e) { System.out.println(e); }
  }
}
