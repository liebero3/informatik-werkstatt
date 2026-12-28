import java.util.*;

interface Vergleich<T> { int vgl(T a, T b); }
class Laenge implements Vergleich<String> {
  public int vgl(String a, String b) { return a.length() - b.length(); }
}
class Knoten<T extends Comparable<T>> implements Comparable<Knoten<T>> {
  T w;
  Knoten(T w) { this.w = w; }
  public int compareTo(Knoten<T> k) { return w.compareTo(k.w); }
  public String toString() { return "K" + w; }
}
abstract class Tier implements Comparable<Tier> {
  abstract int g();
  public int compareTo(Tier t) { return Integer.compare(g(), t.g()); }
}
class Hund extends Tier {
  int g() { return 3; }
}
class Katze extends Tier {
  int g() { return 2; }
}
public class Main {
  static <T> T max(ArrayList<T> l, Vergleich<T> v) {
    T m = null;
    for (T t : l) if (m == null || v.vgl(t, m) > 0) m = t;
    return m;
  }
  static <T extends Comparable<? super T>> T gr(ArrayList<? extends T> l) {
    T m = l.get(0);
    for (T t : l) if (t.compareTo(m) > 0) m = t;
    return m;
  }
  public static void main(String[] args) {
    ArrayList<String> l = new ArrayList<>();
    l.add("aa");
    l.add("b");
    l.add("ccc");
    System.out.println(max(l, new Laenge()) + gr(l));
    ArrayList<Knoten<Integer>> k = new ArrayList<>();
    k.add(new Knoten<>(3));
    k.add(new Knoten<>(300));
    System.out.println(gr(k));
    ArrayList<Hund> h = new ArrayList<>();
    h.add(new Hund());
    Tier t = gr(h);
    System.out.println(t.g() + new Hund().compareTo(new Katze()));
    Tier z = args.length > 5 ? new Hund() : new Katze();
    System.out.println(z.g());
    Comparable[] c = {3, 1};
    System.out.println(c[0].compareTo(c[1]));
  }
}
