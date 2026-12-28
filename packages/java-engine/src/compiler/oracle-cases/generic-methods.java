import java.util.ArrayList;

class Paar<A, B> {
  private A a;
  private B b;
  Paar(A a, B b) {
    this.a = a;
    this.b = b;
  }
  A erstes() { return a; }
  B zweites() { return b; }
  static <X, Y> Paar<X, Y> von(X x, Y y) { return new Paar<>(x, y); }
  Paar<B, A> tausch() { return new Paar<>(b, a); }
  <C> Paar<A, C> mit(C c) { return new Paar<>(a, c); }
}
class Box<T extends Number> {
  T t;
  Box(T t) { this.t = t; }
  double d() { return t.doubleValue() * 2; }
}
public class Main {
  static <T> T id(T t) { return t; }
  static <T> void tausche(T[] a, int i, int j) {
    T h = a[i];
    a[i] = a[j];
    a[j] = h;
  }
  static double summe(ArrayList<? extends Number> l) {
    double s = 0;
    for (Number n : l) s += n.doubleValue();
    return s;
  }
  static void fuelle(ArrayList<? super Integer> l) {
    for (int i = 0; i < 3; i++) l.add(i);
  }
  static void zeige(ArrayList<?> l) {
    for (Object o : l) System.out.print(o + ";");
    System.out.println(l.size());
  }
  static <T> ArrayList<T> liste(T... t) {
    ArrayList<T> l = new ArrayList<>();
    for (T x : t) l.add(x);
    return l;
  }
  static int sum(int... x) {
    int s = 0;
    for (int i : x) s += i;
    return s;
  }
  public static void main(String[] args) {
    String s = id("x");
    int i = id(5);
    double d = id(2.5);
    System.out.println(s + i + d + id('c') + id(null));
    Paar<String, Integer> p = Paar.von("a", 1);
    Paar<Integer, String> q = p.tausch();
    int e = q.erstes();
    System.out.println(e + q.zweites() + p.mit(2.0).zweites());
    System.out.println(Main.<String>id("w").length());
    Integer[] a = {1, 2, 3};
    tausche(a, 0, 2);
    System.out.println(a[0] + "" + a[2]);
    ArrayList<Integer> l = new ArrayList<>();
    fuelle(l);
    ArrayList<Number> ln = new ArrayList<>();
    fuelle(ln);
    ln.add(2.5);
    System.out.println(summe(l) + " " + summe(ln));
    zeige(l);
    zeige(ln);
    System.out.println(new Box<>(5).d() + new Box<Double>(2.5).d());
    System.out.println(liste(1, 2, 3) + "" + liste("a") + liste() + sum() + sum(1) + sum(1, 2, 3) + sum(new int[]{4, 5}));
    ArrayList<String> ls = liste("x", "y");
    for (String t : ls) System.out.print(t.toUpperCase());
    System.out.println(liste(1, 2.5).get(1));
  }
}
