import java.util.*;

class Baum implements Iterable<Integer> {
  int w;
  Baum l, r;
  Baum(int w) { this.w = w; }
  void ein(int x) {
    if (x < w) {
      if (l == null) l = new Baum(x);
      else l.ein(x);
    } else {
      if (r == null) r = new Baum(x);
      else r.ein(x);
    }
  }
  void sammle(ArrayList<Integer> a) {
    if (l != null) l.sammle(a);
    a.add(w);
    if (r != null) r.sammle(a);
  }
  @Override public Iterator<Integer> iterator() {
    ArrayList<Integer> a = new ArrayList<>();
    sammle(a);
    return a.iterator();
  }
}
class Leer implements Iterable<String> {
  public Iterator<String> iterator() { return null; }
}
class Wirft implements Iterable<String>, Iterator<String> {
  public Iterator<String> iterator() {
    System.out.print("it ");
    return this;
  }
  public boolean hasNext() {
    System.out.print("hn ");
    return true;
  }
  public String next() { throw new IllegalStateException("kaputt"); }
}
public class Main {
  public static void main(String[] args) {
    Baum b = new Baum(5);
    for (int x : new int[]{3, 8, 1, 9, 5}) b.ein(x);
    int n = 0;
    aussen: for (int x : b) {
      for (int y : b) {
        if (y > x) continue aussen;
        if (x == 9) break aussen;
        n += y;
      }
    }
    System.out.println(n);
    try {
      for (String s : new Leer()) { }
    } catch (NullPointerException e) { System.out.println("no iterator"); }
    try {
      for (String s : new Wirft()) { }
    } catch (IllegalStateException e) { System.out.println(e.getMessage()); }
    for (final Integer x : b) { System.out.print(x + (x == 5 ? "!" : "")); }
    System.out.println();
    for (String[] z : new String[][]{{"a", "b"}, {"c"}}) for (String s : z) System.out.print(s);
    for (char c : "xyz".toCharArray()) System.out.print((int) c);
    for (long v : new int[]{1, 2}) System.out.print(v * 3000000000L);
    for (Integer v : new int[]{1, 2}) System.out.print(v.equals(1));
    for (Object v : new double[]{1, 2}) System.out.print(v);
  }
}
