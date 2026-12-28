import java.util.*;
import java.util.function.*;

public class Main {
  interface Task {
    void run();
  }

  static void act(Runnable r) {
    System.out.print("Runnable ");
    r.run();
  }

  static <T> T act(Supplier<T> s) {
    System.out.print("Supplier ");
    return s.get();
  }

  static void take(Consumer<String> c) {
    System.out.println("Consumer");
  }

  static void take(Function<String, Integer> f) {
    System.out.println("Function");
  }

  static void number(IntFunction<Object> f) {
    System.out.println("IntFunction");
  }

  static void number(BiFunction<Integer, Integer, Object> f) {
    System.out.println("BiFunction");
  }

  static void result(IntSupplier s) {
    System.out.println("IntSupplier");
  }

  static void result(Supplier<Integer> s) {
    System.out.println("Supplier<Integer>");
  }

  static void any(Object o) {
    System.out.println("Object");
  }

  static void any(Runnable r) {
    System.out.println("Runnable");
  }

  static <T> T same(T value) {
    return value;
  }

  static <T> T pick(boolean first, T a, T b) {
    return first ? a : b;
  }

  static <A, B, C> Function<A, C> chain(Function<A, B> f, Function<B, C> g) {
    return a -> g.apply(f.apply(a));
  }

  static <T, R> ArrayList<R> map(ArrayList<T> list, Function<? super T, ? extends R> f) {
    ArrayList<R> result = new ArrayList<>();
    for (T t : list) result.add(f.apply(t));
    return result;
  }

  static <T> T fold(ArrayList<T> list, T start, BinaryOperator<T> f) {
    T result = start;
    for (T t : list) result = f.apply(result, t);
    return result;
  }

  static <T extends Comparable<T>> T best(ArrayList<T> list, Comparator<? super T> c) {
    T result = list.get(0);
    for (T t : list) if (c.compare(t, result) > 0) result = t;
    return result;
  }

  static int one() {
    return 1;
  }

  public static void main(String[] args) {
    act(() -> System.out.println("print"));
    act(() -> { });
    System.out.println(act(() -> 5));
    System.out.println(act(() -> {
      return "text";
    }));
    act(() -> {
      System.out.println("block");
    });
    act(() -> {
      while (true) {
        if (args.length == 0) break;
      }
      System.out.println("loop");
    });
    System.out.println(act(Main::one));
    take((String s) -> s.length());
    take(String::length);
    take((String s) -> {
      s.length();
    });
    number(a -> a);
    number((a, b) -> a);
    result(() -> 1);
    result(() -> Integer.valueOf(1));
    any(() -> { });
    any("text");

    Runnable direct = same(() -> System.out.println("same"));
    direct.run();
    Function<Integer, Integer> picked = pick(args.length == 0, x -> x + 1, x -> x - 1);
    System.out.println(picked.apply(1));
    Function<String, Boolean> even = chain(String::length, n -> n % 2 == 0);
    System.out.println(even.apply("ab") + " " + chain((String s) -> s + "!", s -> s.length()).apply("abc"));

    ArrayList<String> words = new ArrayList<>();
    words.add("ccc");
    words.add("a");
    words.add("bb");
    ArrayList<Integer> lengths = map(words, w -> w.length());
    System.out.println(lengths + " " + map(lengths, n -> n * 1.5) + " " + map(words, w -> w.charAt(0)));
    System.out.println(fold(lengths, 0, (a, b) -> a + b) + " " + fold(words, "", String::concat));
    System.out.println(best(words, Comparator.naturalOrder()) + " " + best(words, Comparator.comparing(w -> -w.length())));
    System.out.println(best(words, (a, b) -> b.compareTo(a)));
    var supplier = (Supplier<List>) () -> null;
    System.out.println(supplier.get() == null);
  }
}
