import java.util.*;
import java.util.function.*;

public class Main {
  static void check(String name, Runnable r) {
    try {
      r.run();
    } catch (NullPointerException e) {
      System.out.println(name + " NullPointerException");
    }
  }

  public static void main(String[] args) {
    Function<Integer, Integer> plus = x -> x + 1;
    Function<Integer, Integer> times = x -> x * 2;
    System.out.println(plus.andThen(times).apply(3) + " " + plus.compose(times).apply(3));
    System.out.println(plus.andThen(x -> "n" + x).apply(1) + Function.<String>identity().apply("i"));
    Function<Integer, Integer> chain = Function.identity();
    for (int i = 0; i < 4; i++) chain = chain.andThen(times);
    System.out.println(chain.apply(1));

    Predicate<String> isEmpty = String::isEmpty;
    Predicate<String> isLong = s -> {
      System.out.print("long? ");
      return s.length() > 3;
    };
    System.out.println(isEmpty.or(isLong).test("") + " " + isEmpty.or(isLong).test("abcd"));
    System.out.println(isEmpty.and(isLong).test("abcd") + " " + isEmpty.negate().and(isLong).test("ab"));
    System.out.println(Predicate.isEqual("a").test("a") + " " + Predicate.isEqual(null).test(null) + " " + Predicate.not(isEmpty).test("x"));

    StringBuilder log = new StringBuilder();
    Consumer<String> first = s -> log.append("1").append(s);
    first.andThen(s -> log.append("2").append(s)).andThen(first).accept("x");
    BiConsumer<String, Integer> pair = (s, n) -> log.append(s + n);
    pair.andThen((s, n) -> log.append(n + s)).accept("p", 5);
    System.out.println(log);

    BiFunction<Integer, Integer, Integer> add = Integer::sum;
    System.out.println(add.andThen(n -> n * n).apply(2, 3));
    BiPredicate<Integer, Integer> less = (a, b) -> a < b;
    System.out.println(less.test(1, 2) + " " + less.negate().test(1, 2) + " " + less.and((a, b) -> a > 0).test(0, 2) + " " + less.or((a, b) -> a == 5).test(5, 2));
    UnaryOperator<String> twice = s -> s + s;
    System.out.println(twice.andThen(String::length).apply("abc") + UnaryOperator.<String>identity().apply("u"));
    BinaryOperator<String> shorter = BinaryOperator.minBy(Comparator.comparing(String::length));
    BinaryOperator<Integer> greater = BinaryOperator.maxBy(Comparator.naturalOrder());
    System.out.println(shorter.apply("aa", "bb") + shorter.apply("aaa", "b") + greater.apply(3, 7));

    IntUnaryOperator inc = x -> x + 1;
    System.out.println(inc.andThen(x -> x * 10).applyAsInt(1) + " " + inc.compose(x -> x * 10).applyAsInt(1) + " " + IntUnaryOperator.identity().applyAsInt(4));
    IntPredicate even = x -> x % 2 == 0;
    System.out.println(even.negate().test(3) + " " + even.and(x -> x > 2).test(2) + " " + even.or(x -> x > 2).test(3));
    IntFunction<String> name = i -> "#" + i;
    IntToDoubleFunction half = i -> i / 2.0;
    IntToLongFunction big = i -> i * 10_000_000_000L;
    ToIntFunction<String> size = String::length;
    ToDoubleFunction<Integer> third = i -> i / 3.0;
    ToLongBiFunction<Integer, Integer> product = (a, b) -> (long) a * b;
    ObjIntConsumer<String> repeat = (s, n) -> {
      for (int i = 0; i < n; i++) System.out.print(s);
      System.out.println();
    };
    System.out.println(name.apply(3) + half.applyAsDouble(3) + " " + big.applyAsLong(3) + " " + size.applyAsInt("abc") + third.applyAsDouble(1) + " " + product.applyAsLong(100000, 100000));
    repeat.accept("ab", 3);
    LongBinaryOperator longSum = Long::sum;
    DoubleBinaryOperator power = Math::pow;
    BooleanSupplier yes = () -> true;
    DoubleFunction<Integer> round = d -> (int) d;
    LongPredicate positive = l -> l > 0;
    System.out.println(longSum.applyAsLong(1L << 40, 1) + " " + power.applyAsDouble(2, 10) + yes.getAsBoolean() + round.apply(2.9) + positive.test(-1));

    check("andThen", () -> plus.andThen(null));
    check("compose", () -> plus.compose(null));
    check("and", () -> isEmpty.and(null));
    check("accept", () -> first.andThen(null));
    check("identity", () -> System.out.println(Function.identity().apply(null)));
  }
}
