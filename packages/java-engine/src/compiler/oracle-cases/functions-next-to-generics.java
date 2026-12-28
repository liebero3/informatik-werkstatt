import java.util.*;
import java.util.function.*;

/** Lambda expressions that never end or use pattern variables, and open calls in places for unknown types. */
public class Main {
  static final boolean YES = true;
  static final int ONE = 1;
  static class Box<T> {
    T value;
    Box() { }
    Box(T value) { this.value = value; }
    void set(T value) { this.value = value; }
  }
  static class NumberBox<T extends Number> { T value; }
  static class Animal { }
  static class Dog extends Animal { }
  static class Cat extends Animal { }

  static int turns = 0;
  static boolean isThird() { return ++turns % 3 == 0; }
  static String choose(Function<Integer, Integer> f) { return "function "; }
  static String choose(Consumer<Integer> f) { return "consumer "; }
  static String one(Function<Integer, Integer> f) { return "one "; }
  static <T> T same(T a) { return a; }
  static <T> T pick(T a, T b) { return a; }
  static <T> T first(ArrayList<T> l) { return l.get(0); }
  static <T> T call(Supplier<T> s) { return s.get(); }
  static <T> ArrayList<T> listOf(T value) { ArrayList<T> l = new ArrayList<>(); l.add(value); return l; }

  /** Without a way to its end, a block gives a value and gives none. */
  static void endless() {
    System.out.println(one(x -> { while (true) turns++; }) + one(x -> { while (YES) turns++; }) + one(x -> { while (Main.YES) turns++; })
        + one(x -> { for (; ONE == 1; ) turns++; }) + one(x -> { do turns++; while (YES); }) + one(x -> { while (YES) { if (isThird()) return x; } }));
    System.out.println(choose((Integer x) -> { while (YES) turns++; }) + choose((Integer x) -> { while (x == 1) turns++; })
        + choose((Integer x) -> { throw new RuntimeException(); }) + choose((Integer x) -> { if (YES) throw new RuntimeException(); }));
    Supplier<Integer> s = () -> { while (YES) { if (isThird()) return turns; } };
    Supplier<Integer> t = () -> { while (YES) { if (isThird()) break; } return -turns; };
    System.out.println(s.get() + " " + t.get());
  }

  static void patterns(Object o) {
    if (o instanceof String text) {
      Runnable r = () -> System.out.println(text + "!");
      r.run();
    }
    if (!(o instanceof String text)) {
      System.out.println("no text");
      return;
    }
    Supplier<Supplier<String>> twice = () -> () -> text + text;
    Supplier<String> chosen = o instanceof String s && s.length() == 1 ? () -> s : () -> "long";
    Function<Object, String> f = v -> v instanceof String s ? same(s) : o instanceof String s ? s + "o" : "n";
    System.out.println(twice.get().get() + " " + chosen.get() + " " + f.apply(1) + " " + f.apply("k"));
  }

  static void boxes() {
    Box<? super String> text = new Box<>("a");
    text.value += "x";
    NumberBox<? super Integer> number = new NumberBox<Integer>();
    number.value = 3;
    System.out.println(text.value + " " + number.value);
    Box<? super ArrayList<Integer>> lists = new Box<>();
    lists.set(pick(new ArrayList<>(), new ArrayList<>()));
    lists.value = pick(listOf(5), new ArrayList<>());
    System.out.print(lists.value);
    lists.set(call(() -> listOf(6)));
    System.out.print(lists.value);
    lists.value = call(() -> new ArrayList<>());
    System.out.println(lists.value);
    Box<? super Animal> animals = new Box<>();
    animals.set(pick(new Dog(), new Cat()));
    Box<? super Comparator<Dog>> order = new Box<>();
    order.set(Comparator.comparing(d -> 1));
    System.out.println((animals.value != null) + " " + (order.value != null));
  }

  public static void main(String[] args) {
    endless();
    patterns("a");
    patterns("ab");
    patterns(5);
    boxes();
  }
}
