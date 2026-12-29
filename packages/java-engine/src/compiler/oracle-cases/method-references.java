import java.util.*;
import java.util.function.*;

public class Main {
  static class Base {
    int value() {
      return 1;
    }
  }

  static class Sub extends Base {
    int value() {
      return 2;
    }

    IntSupplier above() {
      return super::value;
    }

    IntSupplier own() {
      return this::value;
    }
  }

  static class Box<T> {
    final T content;

    Box(T content) {
      this.content = content;
    }

    T get() {
      return content;
    }

    static <U> Box<U> of(U content) {
      return new Box<>(content);
    }
  }

  int id = 3;

  int add(int x) {
    return id + x;
  }

  static Main create() {
    System.out.println("create");
    return new Main();
  }

  static int sum(int... values) {
    int total = 0;
    for (int v : values) total += v;
    return total;
  }

  static String over(Object o) {
    return "Object";
  }

  static String over(String s) {
    return "String";
  }

  static String over(int i) {
    return "int";
  }

  static String over(Integer i) {
    return "Integer";
  }

  static int index(String name) {
    System.out.println(name);
    return 0;
  }

  public static void main(String[] args) {
    IntBinaryOperator max = Math::max;
    IntUnaryOperator bound = create()::add;
    System.out.println("later");
    System.out.println(bound.applyAsInt(1) + bound.applyAsInt(2) + max.applyAsInt(3, 9));
    BiFunction<Main, Integer, Integer> unbound = Main::add;
    System.out.println(unbound.apply(new Main(), 4));
    Sub sub = new Sub();
    System.out.println(sub.above().getAsInt() + " " + sub.own().getAsInt());

    Main nothing = null;
    try {
      IntUnaryOperator never = nothing::add;
      System.out.println("not here");
    } catch (NullPointerException e) {
      System.out.println("NPE " + e.getMessage());
    }
    try {
      unbound.apply(null, 1);
    } catch (NullPointerException e) {
      System.out.println("NPE " + e.getMessage());
    }
    Main changing = new Main();
    IntUnaryOperator kept = changing::add;
    changing.id = 100;
    changing = null;
    System.out.println(kept.applyAsInt(1));
    Runnable[] tasks = {() -> System.out.println("task 0")};
    Runnable fromArray = tasks[index("index")]::run;
    tasks[0] = null;
    fromArray.run();

    Function<String, String> forString = Main::over;
    Function<Object, String> forObject = Main::over;
    IntFunction<String> forInt = Main::over;
    Function<Integer, String> forInteger = Main::over;
    System.out.println(forString.apply("") + forObject.apply("") + forInt.apply(1) + forInteger.apply(1));

    IntBinaryOperator packed = Main::sum;
    IntSupplier empty = Main::sum;
    Function<int[], Integer> direct = Main::sum;
    System.out.println(packed.applyAsInt(1, 2) + " " + empty.getAsInt() + " " + direct.apply(new int[] {4, 5}));

    Supplier<Main> constructor = Main::new;
    System.out.println(constructor.get().id + " " + (constructor.get() == constructor.get()));
    Function<String, Box<String>> boxed = Box::new;
    Function<Integer, Box<Integer>> generic = Box::of;
    Function<Box<String>, String> content = Box::get;
    System.out.println(content.apply(boxed.apply("in")) + generic.apply(8).get());
    IntFunction<int[]> array = int[]::new;
    Function<Integer, String[][]> nested = String[][]::new;
    System.out.println(array.apply(4).length + " " + nested.apply(2).length + nested.apply(2)[0]);
    try {
      array.apply(-1);
    } catch (NegativeArraySizeException e) {
      System.out.println(e.getMessage());
    }
    Supplier<ArrayList<String>> list = ArrayList::new;
    ArrayList<String> words = list.get();
    Consumer<String> adder = words::add;
    adder.accept("w");
    System.out.println(words);

    Function<String, Integer> parse = Integer::parseInt;
    Function<Object, String> text = Object::toString;
    Function<Object, String> valueOf = String::valueOf;
    Predicate<String> isAbc = "abc"::equals;
    Comparator<String> byText = String::compareTo;
    System.out.println(parse.apply("12") + text.apply(5) + valueOf.apply(null) + isAbc.test("abc") + byText.compare("a", "c"));
    Consumer<Object> print = System.out::println;
    print.accept("x");
    print.accept(null);
    print.accept('c');
    Runnable ignored = Main::create;
    ignored.run();
    LongSupplier widened = "four"::length;
    DoubleUnaryOperator root = Math::sqrt;
    Function<Integer, Double> toDouble = Integer::doubleValue;
    BinaryOperator<Integer> sumOf = Integer::sum;
    System.out.println(widened.getAsLong() + " " + root.applyAsDouble(16) + " " + toDouble.apply(3) + " " + sumOf.apply(2, 5));
  }
}
