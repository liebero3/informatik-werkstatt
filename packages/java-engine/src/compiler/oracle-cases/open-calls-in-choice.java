import java.util.*;
import java.util.function.*;

/** A call whose types its place decides about: which methods take its result, and what it has in common with others. */
public class Main {
  static class Box<T> {
    T value;
    Box(T value) { this.value = value; }
    T get() { return value; }
  }
  interface Tag { default int id() { return 4; } }
  static class Animal { }
  static class Cat extends Animal implements Tag { }

  static <T> T make(Supplier<T> s) { return s.get(); }
  static <T> T same(T x) { return x; }
  static <T> T pick(T a, T b) { return b; }
  static <T> boolean both(T a, T b) { return true; }
  static <T extends Number> T number() { return null; }
  static <T extends Number> T numberFrom(Supplier<T> s) { return s.get(); }
  static <T extends Number> ArrayList<T> numbers() { return new ArrayList<>(); }
  static <T> ArrayList<T> sameList(ArrayList<T> l) { return l; }
  static <T extends Number> T[] manyNumbers(T... values) { return values; }
  static <A, B> Function<A, B> wrap(Function<A, B> f) { return f; }
  static <A, B> B run(A a, Function<? super A, ? extends B> f) { return f.apply(a); }
  static String describe(Object o) { return "<" + o + ">"; }
  static <A, B> Function<A, B> loose(Function<? super A, ? extends B> f) { return x -> f.apply(x); }
  static <T> Supplier<T> delay(Supplier<Supplier<T>> s) { return s.get(); }
  static <T> T unwrap(Supplier<Supplier<T>> s) { return s.get().get(); }
  static <T> T deep(Supplier<Supplier<Supplier<T>>> s) { return s.get().get().get(); }

  static String order(Comparator<Integer> c) { return "integers "; }
  static String order(Object o) { return "object "; }
  static String lists(Comparator<ArrayList<Integer>> c) { return "lists "; }
  static String lists(Object o) { return "object "; }
  static String animals(Comparator<? extends Animal> c) { return "animals "; }
  static String animals(Object o) { return "object "; }
  static String function(Function<Integer, Integer> f) { return "function "; }
  static String function(Object o) { return "object "; }
  static String list(ArrayList<Integer> l) { return "list "; }
  static String list(Object o) { return "object "; }
  static String text(String s) { return "text "; }
  static String text(Object o) { return "object "; }
  static String array(String[] s) { return "array "; }
  static String array(Object o) { return "object "; }
  static <T> String any(Comparator<T> c) { return "comparator "; }
  static String any(Object o) { return "object "; }

  static void choices() {
    Function<Integer, Integer> inc = n -> n + 1;
    System.out.println(order(Comparator.comparing(ArrayList<String>::size))
        + order(Comparator.comparing((ArrayList<String> l) -> l.size()))
        + order(Comparator.nullsFirst(Comparator.comparing((Animal a) -> 1)))
        + order(Comparator.comparing((Integer n) -> -n))
        + order(Comparator.comparing((Number n) -> n.intValue())));
    System.out.println(lists(Comparator.comparing(ArrayList<String>::size)) + lists(Comparator.comparing(ArrayList<Integer>::size)));
    System.out.println(function(inc.compose((ArrayList<String> l) -> l.size())) + function(inc.compose((Integer n) -> n)));
    System.out.println(list(make(() -> new ArrayList<String>())) + list(make(() -> new ArrayList<Integer>())) + list(make(() -> new ArrayList<>())));
    System.out.println(text(number()) + text(same(number())) + text(make(() -> number())) + text(numberFrom(() -> null)) + text(make(() -> "a")));
    System.out.println(array(make(() -> manyNumbers())) + array(make(() -> new String[0])));
    System.out.println(any(Comparator.naturalOrder()) + any(Comparator.<String>naturalOrder()) + any(Comparator.nullsFirst(Comparator.nullsLast(Comparator.naturalOrder()))));
  }

  static void commonTypes() {
    Comparator<Integer> integers = Comparator.naturalOrder();
    Comparator<Box<Integer>> boxes = Comparator.comparing(Box<Integer>::get);
    Object first = pick(integers, Comparator.comparing(Map.Entry<String, Integer>::getKey));
    Object second = pick(boxes, Comparator.comparing(Box<String>::get));
    var third = pick(Comparator.comparing((ArrayList<String> l) -> l.size()), integers);
    Comparator<Integer> fourth = pick(Comparator.comparing((Number n) -> -n.intValue()), integers);
    System.out.println((first == second) + " " + (third == integers) + " " + fourth.compare(1, 2));
    System.out.println(both(integers, Comparator.comparing(Map.Entry<String, Integer>::getValue)));
  }

  /** The value has to be a class and an interface at the same time. */
  static void severalTypes() {
    Comparator<? extends Animal> tags = Comparator.comparing((Tag t) -> t.id());
    Comparator<? extends Animal> entries = Comparator.comparing(Map.Entry<String, Integer>::getKey);
    Function<? extends Integer, ? super Integer> values = loose(Map.Entry<String, Integer>::getValue);
    Function<? extends Integer, ? super Animal> others = wrap(Map.Entry<String, Integer>::getValue);
    System.out.println((tags != null) + " " + (entries != null) + " " + (values != others));
    System.out.println(animals(Comparator.comparing(Map.Entry<String, Integer>::getKey)) + animals(Comparator.comparing(String::length))
        + animals(Comparator.nullsFirst(Comparator.nullsLast(Comparator.comparing(Map.Entry<String, Integer>::getKey)))));
    System.out.println(any(entries != null ? Comparator.comparing((Animal a) -> 2) : Comparator.comparing((Tag t) -> "q"))
        + any(entries != null ? Comparator.comparing((Animal a) -> 2) : Comparator.comparing((String s) -> "q")));
  }

  /** Nothing is known about the types of the inner calls until the outer ones have found theirs. */
  static void innerCalls() {
    Function<Integer, Integer> inc = n -> n + 1;
    Function<Box<? extends Integer>, Box<? extends Integer>> self = b -> b;
    String text = run(7, same(Main::describe));
    int twice = run(7, pick((var x) -> x, x -> { return x * 2; }));
    int next = run(7, inc.compose(same((Integer x) -> x * 10)));
    int value = run(new Box<>(9), wrap(pick(inc.compose(b -> b.get()), wrap(b -> b.get()))));
    System.out.println(text + " " + twice + " " + next + " " + value);
    ArrayList<Box<? extends Integer>> boxes = new ArrayList<>();
    boxes.add(new Box<>(2));
    boxes.add(new Box<>(1));
    boxes.sort(Comparator.comparing(pick(wrap(b -> boxes.isEmpty() ? 3 : b.get()), self.andThen(b -> b.get()))));
    System.out.println(boxes.get(0).get());
    ArrayList<String> words = new ArrayList<>();
    words.add("bb");
    words.add("a");
    words.sort(Comparator.comparing(pick(wrap(w -> w), wrap((String w) -> w.trim()).compose(wrap(Function.identity()))), (a, b) -> a.compareTo(b)));
    System.out.println(words);
  }

  static void bounds() {
    var list = sameList(numbers());
    list.add(null);
    Number first = list.get(0);
    ArrayList<Integer> whole = sameList(numbers());
    whole.add(3);
    System.out.println(first + " " + list.size() + " " + (whole.get(0) + 1));
  }

  static void unknownTypes() {
    Box<? extends Integer> box = new Box<>(7);
    var a = delay(() -> () -> box.get());
    var b = delay(() -> box::get);
    Supplier<? extends Integer> c = delay(() -> () -> box.get());
    Supplier<? extends Integer> d = delay(() -> box::get);
    System.out.println(a.get() + b.get() + c.get() + d.get());
    var e = unwrap(() -> () -> box.get());
    var f = unwrap(() -> box::get);
    Integer g = deep(() -> () -> () -> box.get());
    int h = deep(() -> () -> box::get);
    System.out.println(e + f + g + h);
    Box<? extends Box<? extends Integer>> outer = new Box<>(box);
    System.out.println(unwrap(() -> outer::get).get() + unwrap(() -> () -> outer.get().get()) + delay(() -> () -> outer.get()).get().get());
    Box<?> open = new Box<>("open");
    Object text = unwrap(() -> open::get);
    System.out.println(text + " " + delay(() -> open::get).get());
    ArrayList<? extends Integer> numbers = new ArrayList<Integer>();
    Supplier<? extends Integer> size = delay(() -> numbers::size);
    System.out.println(size.get());
  }

  public static void main(String[] args) {
    choices();
    commonTypes();
    severalTypes();
    innerCalls();
    bounds();
    unknownTypes();
  }
}
