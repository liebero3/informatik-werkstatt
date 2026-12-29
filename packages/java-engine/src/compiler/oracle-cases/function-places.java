import java.util.function.*;

/** Functions in start values, in constructors and in the arguments of `this(...)` and `super(...)`. */
public class Main {
  static class Base {
    final Supplier<Object> source;
    Base(Supplier<Object> source) { this.source = source; }
    static int one() { return 1; }
    int two() { return 2; }
  }

  static class Derived extends Base {
    int field = 3;
    Derived(int p) { super(() -> p + one()); }
    Derived() { this(4); }
    Derived(String text) { super(text::length); }
    Derived(boolean b) { super(Base::one); }
    Supplier<Object> inherited() { return super::two; }
  }

  static class Order {
    Supplier<Integer> later = () -> this.x;
    Runnable change = () -> { x = 5; };
    Supplier<Integer> fromStatic = () -> s;
    static Supplier<Integer> byName = () -> Order.late;
    int x = 1;
    static int s = 2;
    static int late = 7;
    final int f;
    final Supplier<Integer> own;
    Order() {
      f = 8;
      own = () -> f;
    }
    Order(int f) {
      this();
      Supplier<Integer> again = () -> this.f + f;
      System.out.println(again.get());
    }
  }

  enum Kind {
    SIMPLE(() -> 1), DOUBLE(() -> 2 * Kind.SIMPLE.value.get()), LAST(() -> 9);
    static final int CONSTANT = 4;
    static int count = 3;
    final Supplier<Integer> value;
    final Supplier<Integer> constant = () -> CONSTANT;
    Kind(Supplier<Integer> value) { this.value = value; }
    Supplier<Integer> counted() { return () -> count++; }
  }

  record Even(int x) {
    Even {
      IntPredicate isEven = n -> n % 2 == 0;
      if (!isEven.test(x)) x++;
    }
  }

  interface Reads { void go() throws java.io.IOException; }
  interface Fails { void go() throws Exception; }
  interface Both extends Reads, Fails { }

  public static void main(String[] args) {
    System.out.println(new Derived().source.get() + " " + new Derived("abc").source.get() + " " + new Derived(true).source.get());
    System.out.println(new Derived().inherited().get());
    Order o = new Order(10);
    System.out.println(o.later.get() + " " + o.fromStatic.get() + " " + Order.byName.get() + " " + o.own.get());
    o.change.run();
    System.out.println(o.later.get());
    for (Kind k : Kind.values()) System.out.println(k + " " + k.value.get() + k.constant.get() + k.counted().get());
    System.out.println(new Even(3) + " " + new Even(4));
    Both both = () -> { throw new java.io.IOException("no file"); };
    try {
      both.go();
    } catch (java.io.IOException e) {
      System.out.println(e.getMessage());
    }
  }
}
