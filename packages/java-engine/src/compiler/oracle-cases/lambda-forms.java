import java.util.*;
import java.util.function.*;

public class Main {
  interface Op {
    int go(int a, int b);

    default Op swapped() {
      return (x, y) -> go(y, x);
    }

    static Op twice(Op inner) {
      return (a, b) -> inner.go(inner.go(a, b), b);
    }
  }

  interface Wide {
    long sum(byte b, short s, char c, double d, boolean z);
  }

  interface Many {
    int count(int... values);
  }

  enum Calc {
    PLUS("+", (a, b) -> a + b),
    TIMES("*", (a, b) -> {
      int product = a * b;
      return product;
    });

    final String sign;
    final IntBinaryOperator op;

    Calc(String sign, IntBinaryOperator op) {
      this.sign = sign;
      this.op = op;
    }
  }

  record Label(int number, Supplier<String> text) {
    Label {
      Supplier<String> old = text;
      text = () -> "[" + old.get() + number + "]";
    }

    Supplier<String> show() {
      return () -> text.get() + number();
    }
  }

  static class Counter {
    int n;
    Runnable step = () -> n++;
    Runnable jump = () -> {
      this.n += 10;
    };

    Counter() {
      Runnable start = () -> this.n = 100;
      start.run();
      step.run();
    }

    IntSupplier reader() {
      return () -> n;
    }
  }

  static int base = 5;
  static Supplier<Integer> doubled = () -> base * 2;
  static final Runnable FROM_BLOCK;
  static Function<Integer, Integer> factorial;

  static {
    int local = 7;
    FROM_BLOCK = () -> System.out.println("block " + (local + base));
    factorial = n -> n <= 1 ? 1 : n * factorial.apply(n - 1);
  }

  Function<Integer, Integer> fib = n -> n < 2 ? n : this.fib.apply(n - 1) + this.fib.apply(n - 2);

  static int attempt(int k) {
    IntSupplier s = () -> {
      try {
        if (k == 0) return 1;
        if (k == 1) throw new IllegalStateException("k");
        return 3;
      } catch (IllegalStateException e) {
        return 4;
      } finally {
        System.out.print("finally" + k + " ");
      }
    };
    return s.getAsInt();
  }

  static int choose(int k) {
    IntUnaryOperator f = x -> switch (x) {
      case 1 -> 10;
      case 2 -> {
        int y = x * k;
        yield y;
      }
      default -> 0;
    };
    return f.applyAsInt(k);
  }

  static Integer firstBig(ArrayList<Integer> values) {
    Predicate<Integer> isBig = v -> {
      for (int i = 0; i < 3; i++) {
        if (v > 10 + i) return true;
      }
      return false;
    };
    for (Integer v : values) if (isBig.test(v)) return v;
    return null;
  }

  public static void main(String[] args) {
    Op minus = (a, b) -> a - b;
    Op typed = (int a, final int b) -> a * b;
    Op inferred = (var a, var b) -> a + b;
    System.out.println(minus.go(5, 3) + " " + minus.swapped().go(5, 3) + " " + Op.twice(typed).go(2, 3) + " " + inferred.go(1, 2));
    Wide wide = (b, s, c, d, z) -> b + s + c + (long) d + (z ? 1 : 0);
    System.out.println(wide.sum((byte) 1, (short) 2, 'a', 3.9, true));
    Many many = values -> values.length;
    System.out.println(many.count() + " " + many.count(4, 5, 6));
    for (Calc c : Calc.values()) System.out.print(c.sign + c.op.applyAsInt(3, 4) + " ");
    System.out.println(new Label(4, () -> "z").show().get());

    Counter counter = new Counter();
    counter.step.run();
    counter.jump.run();
    IntSupplier reader = counter.reader();
    counter.n += 1000;
    System.out.println(reader.getAsInt());
    base = 6;
    System.out.println(doubled.get());
    FROM_BLOCK.run();
    System.out.println(factorial.apply(10) + " " + new Main().fib.apply(12));

    ArrayList<Runnable> later = new ArrayList<>();
    for (int i = 0; i < 3; i++) {
      int j = i;
      later.add(() -> System.out.print(j + " "));
    }
    for (int value : new int[] {7, 8}) later.add(() -> System.out.print(value + " "));
    for (Runnable r : later) r.run();
    System.out.println();

    Function<Integer, Function<Integer, Function<Integer, Integer>>> digits = a -> b -> c -> a * 100 + b * 10 + c;
    System.out.println(digits.apply(1).apply(2).apply(3));
    System.out.println(attempt(0) + "" + attempt(1) + attempt(2));
    System.out.println(choose(1) + " " + choose(2) + " " + choose(3));
    ArrayList<Integer> values = new ArrayList<>();
    values.add(3);
    values.add(12);
    System.out.println(firstBig(values));

    long big = 1L << 40;
    double half = 2.5;
    char letter = 'z';
    boolean yes = true;
    byte small = 3;
    Supplier<String> all = () -> big + " " + half + letter + yes + small + values;
    values.add(1);
    System.out.println(all.get());
    int once;
    if (args.length == 0) once = 1;
    else once = 2;
    IntSupplier fixed = () -> once;
    System.out.println(fixed.getAsInt());

    Object object = (Runnable) () -> System.out.println("cast");
    ((Runnable) object).run();
    System.out.println((object instanceof Runnable) + " " + (object instanceof Supplier));
    Runnable either = args.length > 0 ? () -> System.out.println("a") : () -> System.out.println("b");
    either.run();
    Runnable[] tasks = {() -> System.out.print("0"), () -> System.out.println("1")};
    for (Runnable task : tasks) task.run();
    Supplier<Runnable> deep = () -> () -> System.out.println("deep " + letter);
    deep.get().run();
    if (object instanceof Runnable again && args.length == 0) {
      Runnable twice = () -> {
        again.run();
        again.run();
      };
      twice.run();
    }
  }
}
