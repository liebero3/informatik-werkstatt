import java.util.*;
import java.util.function.*;

/** Which method Java chooses for a function, and which types the function has if the place contains `?`. */
public class Main {
  interface Bounded<T extends Number> { void accept(T value); }
  interface Source<T extends Number> { T get(); }
  interface Pair<A, B extends A> { B other(A a); }
  interface Task { String go(Integer value); }
  interface Shape { default String shape() { return "shape"; } }
  static class Circle implements Shape { }
  interface Drawer<T extends Shape> { String draw(T shape); }

  static class Foo {
    static String toString(int n) { return "static " + n; }
    static void bar(int a, int b) { System.out.println("bar " + a + b); }
    void bar(String s) { System.out.println("bar " + s); }
    static void many(int a, String b) { System.out.println("static many"); }
    void many(int... all) { System.out.println("many " + all.length); }
    static String last(Object first, String... rest) { return "rest " + rest.length; }
    String last(int a, int b) { return "two"; }
    public String toString() { return "Foo"; }
  }
  enum Color { RED, GREEN }

  static void take(Supplier<String> s) { System.out.println("supplier " + s.get()); }
  static void take(IntFunction<String> f) { System.out.println("function " + f.apply(7)); }
  static void check(BooleanSupplier s) { System.out.println("supplier " + s.getAsBoolean()); }
  static void check(DoublePredicate p) { System.out.println("predicate " + p.test(1)); }
  static void use(BiConsumer<Integer, Integer> c) { System.out.print("two: "); c.accept(1, 2); }
  static void use(Consumer<String> c) { System.out.print("one: "); c.accept("s"); }
  static void only(Supplier<String> s) { System.out.println("only " + s.get()); }
  static void parse(Function<String, Color> f) { System.out.println("one " + f.apply("RED")); }
  static void parse(Supplier<Color> s) { System.out.println("none " + s.get()); }
  static void several(BiConsumer<Foo, String> c) { System.out.println("pair"); }
  static void several(IntConsumer c) { System.out.print("one: "); c.accept(3); }
  static void exact(BiFunction<Object, String, String> f) { System.out.println("static " + f.apply("a", "b")); }
  static void exact(Runnable r) { System.out.println("none"); }

  static void run(Task t) { System.out.println("task " + t.go(1)); }
  static void run(Function<Integer, ?> f) { System.out.println("function " + f.apply(1)); }
  static void start(Task t) { System.out.println("task " + t.go(1)); }
  static void start(Function<Integer, ? super String> f) { System.out.println("function " + f.apply(1)); }
  static void each(Consumer<? super Integer> c) { System.out.println("consumer"); }
  static void each(Function<? super Integer, ?> f) { System.out.println("function"); }

  public static void main(String[] args) {
    Bounded<? extends Object> any = x -> System.out.println(x.intValue() + 1);
    Bounded<?> open = x -> System.out.println(x.doubleValue());
    Bounded<? super Integer> above = x -> System.out.println(x + 1);
    above.accept(4);
    Source<? extends Object> source = () -> 5;
    Number number = source.get();
    System.out.println(number);
    Source<? extends Comparable<Integer>> comparable = null;
    Pair<Number, ? extends Integer> pair = n -> n.intValue() + 1;
    System.out.println(pair.other(2));
    Drawer<? extends Object> drawer = s -> s.shape();
    System.out.println(drawer != null && any != null && open != null && comparable == null);

    Integer n = 5;
    Double d = 1.0;
    Foo f = new Foo();
    take(n::toString);
    take(f::toString);
    take(Foo::toString);
    only(f::toString);
    check(d::isNaN);
    use(f::bar);
    several(f::many);
    exact(Foo::last);
    parse(Color::valueOf);

    run((Integer x) -> "r" + x);
    start((Integer x) -> "s" + x);
    each((Integer x) -> x.toString());
    each(Main::text);
  }
  static String text(Object o) { return "t" + o; }
}
