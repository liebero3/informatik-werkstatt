import java.util.ArrayList;

class L<T> {
  T w;
  L<T> n;
  L(T w, L<T> n) {
    this.w = w;
    this.n = n;
  }
  L() { }
  L<T> vorn(T x) { return new L<>(x, this); }
  L<L<T>> huelle() { return new L<>(this, null); }
  <R> L<R> leer() { return new L<>(); }
}
public class Main {
  static <T extends Comparable<T>> void quick(T[] a, int l, int r) {
    if (l >= r) return;
    T p = a[r];
    int i = l;
    for (int j = l; j < r; j++) if (a[j].compareTo(p) < 0) {
      T h = a[i];
      a[i] = a[j];
      a[j] = h;
      i++;
    }
    a[r] = a[i];
    a[i] = p;
    quick(a, l, i - 1);
    quick(a, i + 1, r);
  }
  static <T extends Comparable<T>> ArrayList<T> merge(ArrayList<T> a, ArrayList<T> b) {
    ArrayList<T> c = new ArrayList<>();
    int i = 0, j = 0;
    while (i < a.size() || j < b.size()) if (j >= b.size() || (i < a.size() && a.get(i).compareTo(b.get(j)) <= 0)) c.add(a.get(i++));
    else c.add(b.get(j++));
    return c;
  }
  static <T extends Comparable<T>> ArrayList<T> sort(ArrayList<T> l) {
    if (l.size() < 2) return l;
    ArrayList<T> a = new ArrayList<>(), b = new ArrayList<T>();
    for (int i = 0; i < l.size(); i++) (i % 2 == 0 ? a : b).add(l.get(i));
    return merge(sort(a), sort(b));
  }
  public static void main(String[] args) {
    Double[] d = {3.0, 1.5, 2.25};
    quick(d, 0, 2);
    for (double x : d) System.out.print(x + " ");
    ArrayList<String> s = new ArrayList<>();
    for (String t : "z b f a c".split(" ")) s.add(t);
    System.out.println(sort(s));
    L<String> l = new L<>("a", null).vorn("b");
    System.out.println(l.w + l.n.w + l.huelle().w.w + l.leer().w);
    L<Integer> li = l.leer();
    System.out.println(li.w);
    L<Integer> x = new L<Integer>(3, li);
    int y = x.w + x.n.vorn(4).w;
    System.out.println(y);
  }
}
