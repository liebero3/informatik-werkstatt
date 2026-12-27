import java.util.ArrayList;
import java.util.HashMap;

/** What `c ? a : b` and `T` are if both sides have different type arguments. */
public class Main {
  static <T> ArrayList<T> listOf(T... xs) {
    ArrayList<T> list = new ArrayList<>();
    for (T x : xs) list.add(x);
    return list;
  }
  static <T> T first(T a, T b) { return a; }
  static void show(ArrayList<? extends Number> list) { System.out.println("Zahlen " + list); }

  public static void main(String[] args) {
    boolean q = args.length == 0;
    ArrayList<Integer> whole = listOf(1, 2);
    ArrayList<Double> halves = listOf(2.5);
    ArrayList<String> names = listOf("a");
    for (Number x : (q ? whole : halves)) System.out.println(x.doubleValue());
    for (Number x : (q ? listOf(2.5, 1.5) : new ArrayList<Number>())) System.out.println(x);
    for (Number x : first(whole, halves)) System.out.println(x);
    for (Object x : (q ? listOf("a", true) : names)) System.out.println(x);
    for (var x : (q ? listOf("a", true) : names)) System.out.println(x);
    show(q ? whole : halves);
    show(first(whole, halves));
    var either = q ? whole : halves;
    System.out.println(either.get(0).doubleValue());
    Comparable any = (q ? whole : names).get(0);
    System.out.println(any);
    for (var list : listOf(whole, halves)) System.out.println(list.get(0).intValue());
    var ages = q ? new HashMap<String, Integer>() : new HashMap<String, Double>();
    System.out.println(ages.get("a"));
  }
}
