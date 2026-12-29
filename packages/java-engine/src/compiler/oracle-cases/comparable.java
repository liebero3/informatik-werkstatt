import java.util.ArrayList;

class Schueler implements Comparable<Schueler> {
  String n;
  double s;
  Schueler(String n, double s) {
    this.n = n;
    this.s = s;
  }
  public int compareTo(Schueler o) { return Double.compare(s, o.s); }
  public String toString() { return n; }
}
class Baum<T extends Comparable<T>> {
  T w;
  Baum<T> l, r;
  void ein(T t) {
    if (w == null) { w = t; } else if (t.compareTo(w) < 0) {
      if (l == null) l = new Baum<>();
      l.ein(t);
    } else {
      if (r == null) r = new Baum<>();
      r.ein(t);
    }
  }
  String aus() { return w == null ? "" : (l == null ? "" : l.aus()) + w + " " + (r == null ? "" : r.aus()); }
}
public class Main {
  static <T extends Comparable<T>> void sort(T[] a) {
    for (int i = 0; i < a.length; i++) for (int j = 0; j + 1 < a.length; j++) if (a[j].compareTo(a[j + 1]) > 0) {
      T h = a[j];
      a[j] = a[j + 1];
      a[j + 1] = h;
    }
  }
  static <T extends Comparable<T>> T max(ArrayList<T> l) {
    T m = l.get(0);
    for (T t : l) if (t.compareTo(m) > 0) m = t;
    return m;
  }
  static <T extends Comparable<? super T>> T max2(T a, T b) { return a.compareTo(b) >= 0 ? a : b; }
  public static void main(String[] args) {
    Integer[] a = {5, 3, 200, -7};
    sort(a);
    for (int i : a) System.out.print(i + " ");
    String[] s = {"b", "a", "c"};
    sort(s);
    for (String t : s) System.out.print(t);
    Schueler[] sch = { new Schueler("x", 2.0), new Schueler("y", 1.0) };
    sort(sch);
    System.out.println(sch[0]);
    ArrayList<Double> d = new ArrayList<>();
    d.add(1.5);
    d.add(9.0);
    d.add(-2.0);
    double m = max(d);
    System.out.println(m + " " + max(d));
    Baum<Character> b = new Baum<>();
    for (char c : "informatik".toCharArray()) b.ein(c);
    System.out.println(b.aus());
    Baum<Schueler> bs = new Baum<>();
    bs.ein(sch[0]);
    bs.ein(sch[1]);
    System.out.println(bs.aus());
    System.out.println(max2(3, 4) + max2("a", "b") + max2(2.5, 1.0) + max2('a', 'b') + max2(true, false) + max2(5L, 6L));
    Comparable<String> c = "abc";
    System.out.println(c.compareTo("abd"));
    Comparable<Integer> ci = 5;
    System.out.println(ci.compareTo(7));
  }
}
