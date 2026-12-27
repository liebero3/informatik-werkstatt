import java.util.*;

class Box<T> {
  T value;
  Box(T value) { this.value = value; }
  T get() { return value; }
}

// Calls whose types only the place of the result or another argument decides about.
public class Main {
  static Integer five = 5;
  static Integer nothing = null;
  static Boolean unknown = null;

  static <T> T id(T value) { return value; }
  static <X, Y> X first(X x, Y y) { return x; }
  static <X, Y> Y second(X x, Y y) { return y; }

  @SafeVarargs
  static <T> ArrayList<T> listOf(T... values) {
    ArrayList<T> list = new ArrayList<>();
    for (T value : values) list.add(value);
    return list;
  }
  static <T> ArrayList<T> copy(ArrayList<? extends T> values) {
    ArrayList<T> list = new ArrayList<>();
    for (T value : values) list.add(value);
    return list;
  }

  static void take(ArrayList<Integer> list) { System.out.println("list"); }
  static <T> void take(T other) { System.out.println("any"); }
  static void pick(boolean b, String s) { System.out.println("boolean"); }
  static void pick(int i, double d) { System.out.println("int"); }
  static void show(Object o) { System.out.println((o instanceof Integer) + " " + o); }

  public static void main(String[] args) {
    boolean b = five == 5;
    ArrayList<Double> numbers = listOf(1.5);
    take(first(numbers, 1));
    take(listOf(1, 2));
    ArrayList<Object> objects = first(copy(numbers), 1);
    objects.add("x");
    System.out.println(objects);
    System.out.println(listOf(second(1, null), true).get(1) ? "yes" : "no");
    System.out.println(copy(listOf(copy(numbers), numbers, listOf("a"))));

    // The 5 stays an Integer here, but not in a calculation.
    show(b ? id(5) : 2.0);
    show(b ? (b ? 7L : id(5)) : 2.0);
    System.out.println("" + (b ? id(5) : 2.0));
    var number = b ? id(5) : 2.0;
    System.out.println(number);
    Long none = null;
    show(b ? (b ? none : id(5L)) : 2L);

    try {
      pick(second("a", null), 1.0);
    } catch (NullPointerException e) { System.out.println(e.getMessage()); }
    try {
      if (b ? id(unknown) : unknown) System.out.println("?");
    } catch (NullPointerException e) { System.out.println(e.getMessage()); }
    try {
      System.out.println("" + (b ? Main.<Integer>id(nothing) : 0));
    } catch (NullPointerException e) { System.out.println(e.getMessage()); }
    try {
      System.out.println(String.valueOf(null));
    } catch (NullPointerException e) { System.out.println(e.getMessage()); }
    try {
      Object letter = 'c';
      F f = (F) letter;
    } catch (ClassCastException e) { System.out.println(e.getMessage().contains("; F is in unnamed module")); }
  }
}

interface F { void run(); }
