import java.util.*;
import java.util.function.*;

/** Functions that go through other generic methods before they reach their place. */
public class Main {
  record Person(String name, int age) {
    Person(String name) { this(name, name.length()); }
  }

  static class Animal {
    String name;
    Animal(String name) { this.name = name; }
    String name() { return name; }
  }

  static class Dog extends Animal {
    Dog(String name) { super(name); }
  }

  static class Box<T> {
    T value;
    Box(T value) { this.value = value; }
    T get() { return value; }
    Box<T> self() { return this; }
    public String toString() { return "Box " + value; }
  }

  // The generic variant only fits as long as nothing is known about the argument.
  static <T> ArrayList<T> label(Object o) { return new ArrayList<T>(); }
  static String label(String s) { return "text " + s; }
  static String label(Person p) { return p.name(); }

  static <A, B> Function<A, B> same(Function<A, B> f) { return f; }
  static <A, B> Function<A, B> loose(Function<? super A, ? extends B> f) { return x -> f.apply(x); }
  static <A, B> Function<A, B> starting(A first, Function<A, B> f) { return f; }
  static <A, B, C> Function<A, C> chain(Function<? super A, ? extends B> f, Function<? super B, ? extends C> g) { return x -> g.apply(f.apply(x)); }
  static <T> T last(T a, T b) { return b; }
  static <A, B> B run(A a, Function<? super A, ? extends B> f) { return f.apply(a); }
  static <A, B> B runExactly(A a, Function<A, B> f) { return f.apply(a); }
  static <A, B> ArrayList<B> all(ArrayList<A> list, Function<A, B> f) {
    ArrayList<B> result = new ArrayList<>();
    for (A a : list) result.add(f.apply(a));
    return result;
  }

  static <T> T keep(T t) { return t; }
  static <T> T orElse(Function<String, ? extends T> f, T other) { return other == null ? f.apply("x") : other; }

  static ArrayList<Person> people() {
    ArrayList<Person> list = new ArrayList<>();
    for (String name : "Mia Ben Alexandra Jo".split(" ")) list.add(new Person(name));
    return list;
  }

  static void overloads() {
    Function<String, String> lambda = same(x -> label(x));
    Function<String, String> reference = same(Main::label);
    System.out.println(lambda.apply("a") + ", " + reference.apply("b"));
    ArrayList<Person> list = people();
    list.sort(Comparator.comparing(x -> label(x)));
    System.out.println(list);
    list.sort(Comparator.comparing((Person x) -> label(x)).reversed());
    System.out.println(list);
    Function<Person, Function<String, String>> nested = p -> same(s -> label(p) + label(s));
    System.out.println(nested.apply(new Person("Mia")).apply("c"));
    String chosen = run("d", x -> yes ? label(x) : "no");
    System.out.println(chosen);
  }

  static boolean yes = true;

  static void chains() {
    Function<String, Integer> length = String::length;
    Function<String, Person> find = Person::new;
    var f = find.andThen(length.compose(Person::name));
    int n = f.apply("abc");
    System.out.println(n);
    ArrayList<Person> list = people();
    list.sort(Comparator.comparing(length.compose(Person::name), (a, b) -> b - a));
    System.out.println(list);
    list.sort(Comparator.comparing(length.compose(p -> p.name()), (a, b) -> a - b));
    System.out.println(list);
    list.sort(Comparator.comparing(same(Person::name), Comparator.reverseOrder()));
    System.out.println(list);
    list.sort(Comparator.comparing(same(p -> p.name()), (a, b) -> a.length() - b.length()));
    System.out.println(list);
    list.sort(Comparator.comparing(same(p -> p.name()), Comparator.<String>naturalOrder()));
    System.out.println(list);
    list.sort(Comparator.comparing(same((Person p) -> p.age()), Comparator.naturalOrder()));
    System.out.println(list);
    var g = length.andThen(same(x -> x * 2)).andThen(x -> "=" + x).compose(String::trim);
    System.out.println(g.apply(" four ").length());
    Function<Dog, ? extends Number> dogs = length.compose(Animal::name);
    System.out.println(dogs.apply(new Dog("Rex")));
  }

  static void wrappers() {
    var a = run("abc", same(String::length));
    var b = run("abc", same(x -> x.length()));
    var c = run("abc", same(same(x -> x.length() + 1)));
    var d = run("abc", chain(x -> x + "d", x -> x.length()));
    var e = run("abc", chain(Function.identity(), String::length));
    int sum = a + b + c + d + e;
    System.out.println(sum);
    Number number = 3;
    var increased = runExactly(number, starting(4, x -> x.intValue() + 1));
    System.out.println(increased + 1);
    ArrayList<Person> list = people();
    var copy = all(list, Function.identity());
    System.out.println(copy.get(0).name() + all(list, same(Person::age)).get(1));
    var text = runExactly("e", UnaryOperator.identity());
    System.out.println(text.length() + run("ef", same(Function.identity())).length());
    var person = run(new Person("Zoe"), yes ? Function.identity() : same(x -> x));
    System.out.println(person.name());
    var kept = run("abc", keep(same(x -> x.length()))) + run("abc", keep(keep(same(String::length))));
    System.out.println(kept + 1);
    var chosen = runExactly(7, last(same((Integer x) -> x + "a"), same(Object::toString)));
    System.out.println(chosen.length() + run(7, last(same(x -> 1), same(x -> 2.5))).intValue());
    Function<Integer, Person> find = n -> new Person("P", n);
    Function<String, Integer> length = String::length;
    System.out.println(run(7, find.compose(last(x -> x + 1, length.compose(Object::toString)))));
    list.sort(Comparator.comparing(keep(Function.identity()), (p, q) -> q.age() - p.age()));
    System.out.println(list);
    System.out.println(run("abc", chain(x -> x, starting("d", x -> x))).length());
    System.out.println(run("abc", chain(yes ? x -> x : length.andThen(x -> "" + x), starting("d", x -> x + "e"))).length());
    list.sort(Comparator.comparing(Person::age, Comparator.comparing(yes ? UnaryOperator.identity() : x -> x + 1, Comparator.reverseOrder())));
    System.out.println(list);
    Object other = orElse(same(x -> x + "y"), 1);
    System.out.println(other + orElse(same(x -> x + "y"), null));
  }

  static void commonTypes() {
    Comparator<Integer> numbers = Comparator.naturalOrder();
    Object any = last(numbers, Comparator.comparing(String::length));
    System.out.println(any != null);
    Comparator<Dog> byName = Comparator.comparing(Dog::name);
    Comparator<Dog> chosen = last(byName, Comparator.comparing(Animal::name));
    System.out.println(chosen.compare(new Dog("a"), new Dog("b")) < 0);
    Comparator<Dog> both = last(Comparator.comparing(Animal::name), Comparator.comparing(Dog::name));
    System.out.println(both.compare(new Dog("b"), new Dog("a")) > 0);
    Function<String, Integer> length = String::length;
    var unknown = last(length, length.compose(Animal::name));
    System.out.println(unknown == null);
  }

  static void unknownTypes() {
    ArrayList<Box<? extends Integer>> boxes = new ArrayList<>();
    boxes.add(new Box<>(2));
    boxes.add(new Box<>(1));
    boxes.add(new Box<>(3));
    boxes.sort(Comparator.comparing(Box::get));
    System.out.println(boxes);
    boxes.sort(Comparator.comparing((Box<? extends Integer> b) -> b.get()).reversed());
    System.out.println(boxes);
    boxes.sort(Comparator.comparing(b -> b.self().get()));
    System.out.println(boxes);
    ArrayList<Box<? extends String>> texts = new ArrayList<>();
    texts.add(new Box<>("b"));
    texts.add(new Box<>("a"));
    texts.sort(Comparator.comparing(Box<? extends String>::get));
    System.out.println(texts);
    var f = same((Box<? extends String> b) -> b.get());
    System.out.println(f.apply(texts.get(0)).length());
    Function<Box<? extends String>, ? extends String> g = f;
    System.out.println(g.apply(texts.get(1)));
    System.out.println(run(new Box<>("in"), same(same((Box<? extends String> b) -> b.get()))).length());
    Function<Box<? extends Integer>, Integer> number = same(starting(new Box<>(5), Box<? extends Integer>::get));
    System.out.println(number.apply(new Box<>(6)) + 1);
    Supplier<? extends Integer> five = () -> 5;
    int n = run("x", x -> five.get()) + 1;
    System.out.println(n);
    Box<? extends Animal> dog = new Box<>(new Dog("Rex"));
    System.out.println(run(dog, same(Box<? extends Animal>::get)).name() + run(dog, x -> x.self()).get().name());
    Box<?> open = new Box<>("open");
    Object text = runExactly(open, starting(new Box<>("other"), Box::toString));
    System.out.println(text);
  }

  static void typeArguments() {
    Supplier<ArrayList<String>> list = ArrayList<String>::<String>new;
    Function<String, Person> person = Person::<Integer, String>new;
    IntFunction<int[]> numbers = int[]::<String>new;
    Function<String, Integer> length = String::<Person>length;
    System.out.println(list.get() + " " + person.apply("Ada") + " " + numbers.apply(3).length + " " + length.apply("abcd"));
  }

  public static void main(String[] args) {
    overloads();
    chains();
    wrappers();
    commonTypes();
    unknownTypes();
    typeArguments();
  }
}
