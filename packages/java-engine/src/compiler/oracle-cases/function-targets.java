import java.util.*;
import java.util.function.*;

/** Interfaces that get their only method from several places, and how many parameters a method reference takes. */
public class Main {
  interface AnyMaker { Object get(); }
  interface TextMaker { String get(); }
  interface Both extends AnyMaker, TextMaker { }
  interface BothTurned extends TextMaker, AnyMaker { }
  interface Maker<T> { T make(); }
  interface PlainMaker { Object make(); }
  interface NumberMaker extends Maker<Integer>, PlainMaker { }
  interface Risky { void run() throws java.io.IOException; }
  interface Safe { void run(); }
  interface Calm extends Risky, Safe { }
  static abstract class HalfDone implements Risky, Safe { }
  static class Done extends HalfDone {
    public void run() { System.out.println("done"); }
  }
  static class Fixed implements Both {
    public String get() { return "fixed"; }
  }
  static class Übung {
    int größe = 3;
    int getGröße() { return größe; }
    static int doppelt(Übung ü) { return ü.größe * 2; }
  }

  static String any(AnyMaker m) { return "any " + m.get(); }
  static String text(TextMaker m) { return "text " + m.get(); }
  static <T> String pick(T... values) { return "values " + values.length; }
  static String pick(Runnable r) { return "runnable"; }
  static <T extends Runnable> void all(T... tasks) { for (T task : tasks) task.run(); }
  static String take(Consumer<String> c) { c.accept("one"); return "Consumer"; }
  static String take(BiConsumer<String, String> c) { c.accept("one", "two"); return "BiConsumer"; }
  static String number(Consumer<?> c) { return "?"; }
  static String number(IntConsumer c) { c.accept(1); return "int"; }

  public static void main(String[] args) {
    Both b = () -> "x";
    for (Both each : new Both[] {b, new Fixed()}) {
      String s = each.get();
      TextMaker t = each;
      AnyMaker a = each;
      System.out.println(s + each.get().length() + any(each) + text(each) + t.get() + a.get());
    }
    BothTurned turned = "abc"::toString;
    System.out.println(turned.get().length() + any(turned));
    Supplier<String> bound = b::get;
    Function<Both, String> unbound = Both::get;
    System.out.println(bound.get() + unbound.apply(new Fixed()));
    NumberMaker n = () -> 7;
    PlainMaker plain = n;
    System.out.println(n.make() + 1 + "" + plain.make());
    Calm calm = () -> System.out.println("calm");
    calm.run();
    HalfDone half = new Done();
    try { half.run(); } catch (Exception e) { System.out.println(e); }

    IntFunction<int[]> ints = int [ ] :: new;
    IntFunction<int[][]> rows = int[] []::new;
    IntFunction<ArrayList<?>[]> lists = ArrayList<?>[]::new;
    Function<Integer, Übung[]> own = Übung[]::new;
    System.out.println(ints.apply(4).length + rows.apply(2).length + lists.apply(3).length + own.apply(5).length);
    System.out.println(rows.apply(2)[0] + " " + lists.apply(3)[1]);
    try { ints.apply(-1); } catch (NegativeArraySizeException e) { System.out.println(e); }

    Function<Übung, Integer> getter = Übung::getGröße;
    ToIntFunction<Übung> twice = Übung::doppelt;
    Supplier<Übung> maker = Übung::new;
    System.out.println(getter.apply(maker.get()) + twice.applyAsInt(new Übung()));
    IntBinaryOperator minus = (var x, final var y) -> x - y;
    System.out.println(minus.applyAsInt(5, 3));

    System.out.println(pick(() -> { }) + " " + pick(1, 2));
    all(() -> System.out.println("first"), () -> System.out.println("second"));
    all(() -> System.out.println("only"));
    System.out.println(take(System.out::println) + " " + take(System.out::print));
    System.out.println(number((int x) -> System.out.println(x)) + number((Integer x) -> { }));

    Consumer<? extends Number> c = (Integer x) -> System.out.println(x);
    c.accept(null);
    ((Consumer) c).accept(3);
    try { ((Consumer) c).accept(1.5); } catch (ClassCastException e) { System.out.println("no Integer"); }

    int late;
    do {
      try { if (args.length == 0) continue; } finally { late = 1; }
    } while (false);
    int later;
    search: {
      try { break search; } finally { later = 5; }
    }
    Runnable show = () -> System.out.println(late + later);
    show.run();
  }
}
