import java.util.*;

public class Main {
  @SafeVarargs static <T> ArrayList<T> l(T... t) {
    ArrayList<T> r = new ArrayList<>();
    for (T x : t) r.add(x);
    return r;
  }
  static <T> int len(ArrayList<T> a, ArrayList<T> b) { return a.size() * 10 + b.size(); }
  static double s(ArrayList<Number> l) {
    double d = 0;
    for (Number n : l) d += n.doubleValue();
    return d;
  }
  static <K, V> HashMap<K, V> m(K k, V v) {
    HashMap<K, V> h = new HashMap<>();
    h.put(k, v);
    return h;
  }
  static <T> T first(ArrayList<? extends T> l) { return l.get(0); }
  static <A, B extends A> A oder(A a, B b) { return a == null ? b : a; }
  public static void main(String[] args) {
    System.out.println(len(l(1), l(2.5, 3)));
    System.out.println(s(l(1, 2.5, 3L)));
    ArrayList<Number> n = l(1, 2);
    n.add(2.5);
    System.out.println(n);
    ArrayList<Object> o = l("a", 1);
    System.out.println(o);
    System.out.println(len(new ArrayList<>(), l("x")));
    String f = first(l("q"));
    Object g = first(l(1));
    System.out.println(f + g);
    for (Map.Entry<String, ArrayList<Integer>> e : m("a", l(1, 2)).entrySet()) for (int i : e.getValue()) System.out.print(e.getKey() + i);
    System.out.println(oder(null, 5) + "" + oder("a", "b"));
    ArrayList<ArrayList<Integer>> q = l(l(1), l(2));
    System.out.println(q.get(1).get(0) + 1);
    int sum = 0;
    for (ArrayList<Integer> z : q) for (int i : z) sum += i;
    System.out.println(sum);
    HashMap<String, Double> hd = m("x", 1.5);
    System.out.println(hd.get("x") * 2);
    double dd = hd.getOrDefault("y", 0.0);
    System.out.println(dd);
    int c = Collections(3);
  }
  static int Collections(int x) { return x; }
}
