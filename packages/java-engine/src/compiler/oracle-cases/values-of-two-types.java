import java.util.*;
import java.util.function.*;

/** Values with a class and interfaces in common go to places for the interfaces, also as the result of generic methods. */
public class Main {
  interface Tag { default int id() { return 4; } }
  static class Animal { }
  static class Dog extends Animal implements Tag, Comparable<Animal>, Supplier<String> {
    public int compareTo(Animal other) { return 1; }
    public String get() { return "dog"; }
  }
  static class Cat extends Animal implements Tag, Comparable<Animal>, Supplier<String> {
    public int compareTo(Animal other) { return 2; }
    public String get() { return "cat"; }
  }
  static abstract class Shelf { }
  static class Books extends Shelf implements Iterable<String> {
    public Iterator<String> iterator() { return Main.listOf("book").iterator(); }
  }
  static class Games extends Shelf implements Iterable<String> {
    public Iterator<String> iterator() { return Main.listOf("game").iterator(); }
  }
  static class Box<T> {
    T value;
    Box(T value) { this.value = value; }
    void set(T value) { this.value = value; }
    <S extends T, R extends S> R second(S a, R b) { return b; }
  }
  interface Any { Object get(); }
  interface AnyFrom { Object apply(Integer n); }

  static <T> T pick(T a, T b) { return a; }
  static <T> T same(T a) { return a; }
  static <T> T first(ArrayList<T> l) { return l.get(0); }
  static <T> T call(Supplier<T> s) { return s.get(); }
  static <A, B> B run(A a, Function<A, B> f) { return f.apply(a); }
  static <T> T[] arrayOf(T... values) { return values; }
  static <T> T[] both(T a, T b) { return arrayOf(a, b); }
  static <T> String elements(T... values) {
    return values instanceof Number[] ? "numbers " : values instanceof Comparable[] ? "comparables " : "objects ";
  }
  static <T> ArrayList<T> listOf(T value) { ArrayList<T> l = new ArrayList<>(); l.add(value); return l; }
  static <T> ArrayList<?> hidden(ArrayList<T> l) { return l; }
  static <T> Box<T> of(T value) { return new Box<>(value); }
  static <T> T open(Box<T> b) { return b.value; }

  static String compare(Comparable<Animal> c) { return "comparable "; }
  static String compare(Object o) { return "object "; }
  static <T extends Comparable<Animal>> String compareAll(T t) { return "comparable "; }
  static String compareAll(Object o) { return "object "; }
  static <T extends Comparable<? super T>> String sorted(T t) { return "comparable "; }
  static String sorted(Object o) { return "object "; }
  static String text(Supplier<String> s) { return "supplier "; }
  static String text(Object o) { return "object "; }
  static <T extends Tag> String tagged(T t) { return "tag "; }
  static String tagged(Object o) { return "object "; }
  static String tags(Tag[] t) { return "tags "; }
  static String tags(Object o) { return "object "; }
  static <T extends Tag> String anyTags(T[] t) { return "tags "; }
  static String anyTags(Object o) { return "object "; }
  static <T> String show(ArrayList<T> l) { return "list "; }
  static String show(Object o) { return "object "; }
  static <T> String take(Supplier<ArrayList<T>> s) { return "list "; }
  static String take(Any s) { return "any "; }
  static <T> String takeFrom(Function<Integer, ArrayList<T>> f) { return "list "; }
  static String takeFrom(AnyFrom f) { return "any "; }
  static String check(Box<String[]> b) { return "exact "; }
  static String check(Object o) { return "object "; }
  static <U, T extends ArrayList<U>> String lists(T t) { return "lists "; }
  static String lists(Object o) { return "object "; }
  static String forDogs(ArrayList<? super Dog> l) { return "dogs "; }
  static String forDogs(Object o) { return "object "; }

  static ArrayList<Dog> dogs = listOf(new Dog());
  static ArrayList<Cat> cats = listOf(new Cat());

  static void choices() {
    System.out.println(compare(pick(new Dog(), new Cat())) + compare(same(pick(new Dog(), new Cat())))
        + compareAll(pick(new Dog(), new Cat())) + compareAll(same(pick(new Dog(), new Cat())))
        + sorted(pick(new Dog(), new Cat())) + sorted(first(pick(dogs, cats))));
    System.out.println(text(pick(new Dog(), new Cat())) + text(same(pick(new Dog(), new Cat()))) + text(first(pick(dogs, cats))));
    System.out.println(tagged(pick(new Dog(), new Cat())) + tagged(first(pick(dogs, cats))));
    System.out.println(tags(pick(new Dog[1], new Cat[1])) + tags(same(pick(new Dog[1], new Cat[1]))) + anyTags(pick(new Dog[1], new Cat[1])));
  }

  static void places() {
    Comparable<Animal> c = pick(new Dog(), new Cat());
    Comparable<Animal> d = same(pick(new Cat(), new Dog()));
    Supplier<String> s = first(pick(dogs, cats));
    Tag tag = first(pick(cats, dogs));
    Tag[] tags = pick(new Dog[1], new Cat[2]);
    Tag[] more = same(pick(new Dog[3], new Cat[2]));
    var both = first(pick(dogs, cats));
    System.out.println(c.compareTo(null) + d.compareTo(null) + s.get() + tag.id() + tags.length + more.length + tagged(both) + compare(both));
    for (String book : pick(new Books(), new Games())) System.out.println(book);
    for (String book : same(pick(new Games(), new Books()))) System.out.println(book);
  }

  /** What a lambda expression gives counts value by value. */
  static void results() {
    ArrayList<?> any = dogs;
    ArrayList<?>[] all = { dogs, cats };
    System.out.println(take(() -> pick(dogs, cats)) + take(() -> { return pick(dogs, cats); }) + take(() -> pick(dogs, dogs))
        + take(() -> any) + take(() -> dogs) + take(() -> same(any)));
    System.out.println(takeFrom((Integer n) -> pick(dogs, cats)) + takeFrom((Integer n) -> any) + takeFrom((Integer n) -> dogs));
    System.out.println(show(pick(run(hidden(listOf(1)), Function.identity()), call(() -> all[1]))) + show(run(hidden(listOf(1)), Function.identity())));
  }

  /** Java remembers that nobody knows the exact type of `box.value`, but not for what a method gives back. */
  static void unknownArrays() {
    Box<? extends String[]> box = new Box<>(new String[] { "a" });
    var opened = of(open(box));
    Box<String[]> exact = of(open(box));
    of(box.value).set(new String[1]);
    System.out.println(check(opened) + check(of(open(box))) + check(exact) + check(of(box.value)));
  }

  /** The types of an inner call can still change to what the outer one needs. */
  static void openLists() {
    ArrayList<? super Dog> forAll = new ArrayList<Animal>();
    System.out.println(lists(pick(new ArrayList<>(), dogs)) + lists(pick(listOf(1), listOf("a"))) + lists(pick(dogs, cats)) + lists(5));
    System.out.println(forDogs(pick(dogs, dogs)) + forDogs(pick(forAll, dogs)) + forDogs(pick(dogs, cats)) + forDogs(forAll));
  }

  /** An array for any number of values, and one that another method gives for a `T[]`. */
  static void arraysOfT(boolean isFirst) {
    Comparable<?> five = 5;
    System.out.print(elements(pick(1, 'c'), 2) + elements(same(pick(1, "a")), 2.5) + elements(isFirst ? pick(1, "a") : 2.5));
    System.out.println(elements(pick(1, 2.5), 2) + elements(same(1), five));
    try {
      Object[] texts = same(same(both("a", "b")));
      System.out.println(texts.length);
    } catch (ClassCastException e) {
      System.out.println("no String[]");
    }
    try {
      Object[] values = same(both(same(1), five));
      System.out.println(values.length);
    } catch (ClassCastException e) {
      System.out.println("no Comparable[]");
    }
    Box<?> box = of(5);
    Object nothing = box.second(null, null);
    System.out.println(nothing);
  }

  public static void main(String[] args) {
    choices();
    places();
    results();
    unknownArrays();
    openLists();
    arraysOfT(true);
  }
}
