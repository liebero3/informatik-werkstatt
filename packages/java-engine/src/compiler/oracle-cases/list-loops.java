import java.util.*;

public class Main {
  public static void main(String[] args) {
    ArrayList<String> l = new ArrayList<>();
    l.add("a");
    l.add("b");
    l.add("c");
    l.add("d");
    for (String s : l) System.out.print(s + " ");
    System.out.println();
    for (var s : l) {
      if (s.equals("b")) continue;
      System.out.print(s.length() + s);
    }
    System.out.println();
    try {
      for (String s : l) {
        System.out.print(s);
        if (s.equals("a")) l.remove(s);
      }
    } catch (ConcurrentModificationException e) { System.out.println(e.getMessage() + " " + e); }
    System.out.println(l);
    for (String s : l) {
      System.out.print(s);
      if (s.equals("c")) l.remove(s);
    }
    System.out.println(l);
    try {
      for (String s : l) { l.add("x"); }
    } catch (ConcurrentModificationException e) { System.out.println(e); }
    try {
      for (String s : l) { l.clear(); }
    } catch (ConcurrentModificationException e) { System.out.println(e); }
    for (String s : l) System.out.println("nie");
    Iterator<String> it = l.iterator();
    System.out.println(it.hasNext());
    try { it.next(); } catch (NoSuchElementException e) { System.out.println(e); }
    try { it.remove(); } catch (IllegalStateException e) { System.out.println(e); }
    l.add("q");
    try { it.next(); } catch (ConcurrentModificationException e) { System.out.println(e); }
    l.add("r");
    l.add("s");
    it = l.iterator();
    while (it.hasNext()) {
      String s = it.next();
      if (!s.equals("r")) it.remove();
    }
    System.out.println(l);
    for (int i = 0; i < 3; i++) {
      l.set(0, "z" + i);
      for (String s : l) l.set(0, s + "!");
    }
    System.out.println(l);
    ArrayList<Integer> z = new ArrayList<>();
    for (int i = 0; i < 5; i++) z.add(i * 100);
    int sum = 0;
    for (int i : z) sum += i;
    for (Integer i : z) sum += i;
    for (long i : z) sum += i;
    for (double d : z) sum += d;
    for (Object o : z) sum += (Integer) o;
    for (Number o : z) sum += o.intValue();
    System.out.println(sum);
    z.add(null);
    try { for (int i : z) System.out.print(i + ","); } catch (NullPointerException e) {
      System.out.println(e.getMessage());
    }
    ArrayList<int[]> arr = new ArrayList<>();
    arr.add(new int[]{1,2});
    arr.add(new int[]{3});
    for (int[] a : arr) for (int x : a) System.out.print(x);
    System.out.println();
    ArrayList<ArrayList<Double>> ll = new ArrayList<>();
    ll.add(new ArrayList<>());
    ll.get(0).add(1.5);
    ll.get(0).add(2.0);
    for (ArrayList<Double> i : ll) for (double d : i) System.out.println(d);
    ArrayList<String> n = null;
    try {
      for (String s : n) { }
    } catch (NullPointerException e) { System.out.println(e.getMessage()); }
  }
}
