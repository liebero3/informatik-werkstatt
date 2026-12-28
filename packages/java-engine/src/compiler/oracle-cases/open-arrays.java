import java.util.ArrayList;

/** Which array `T...` creates when its values or its place leave the type open. */
public class Main {
  enum Farbe { ROT }
  enum Form { RUND }
  static class Rang implements Comparable<Rang> { public int compareTo(Rang o) { return 0; } }

  static <T> T[] make(T... xs) { return xs; }
  static <T> T id(T x) { return x; }
  static <T> T first(T a, T b) { return a; }
  static <T extends Number> T number() { return null; }
  static <T extends Comparable<T>> T comparable() { return null; }
  static <A, B extends A> A up(B x) { return x; }
  static <T> T any() { return null; }
  static void show(Object x) {
    System.out.println((x instanceof Integer[]) + " " + (x instanceof Number[]) + " " + (x instanceof String[]) + " " + (x instanceof Comparable[]));
  }
  static void showNumbers(Integer[] x) { show(x); }

  public static void main(String[] args) {
    boolean q = args.length == 0;
    show(id(q ? make() : make(1)));
    show(first(make(), make(1)));
    show(first(make(), new String[0]));
    showNumbers(id(q ? make() : make(1)));
    Integer[] integers = first(make(), make(1)); show(integers);
    Number[] numbers = first(make(), make(2)); show(numbers);
    var either = q ? make() : make(1); show(either);
    for (var inner : make(make(), make(1))) show(inner);

    show(make(number(), true)); show(make("a", number())); show(make(number(), 'c', 1)); show(make(comparable(), number()));
    show(make((q ? number() : 'c'), 'd')); show(make(up(number()), 1)); show(make(up(any()), "a"));
    Double none = up(number()); String text = up(up(any())); System.out.println(none + text);
    String[] texts = make(up(any()), "a"); show(texts);

    show(make(1, "a")); show(make(1, 2.5)); show(make(1, Farbe.ROT)); show(make(Farbe.ROT, Form.RUND));
    show(make(new Rang(), 1)); show(make(new Rang(), new Rang())); show(make(new ArrayList<String>(), 1));
    Comparable[] mixed = null;
    try { mixed = make(1, "a"); } catch (ClassCastException e) { System.out.println(mixed == null); }
    Comparable one = make(1, "a")[0]; System.out.println(one);
  }
}
