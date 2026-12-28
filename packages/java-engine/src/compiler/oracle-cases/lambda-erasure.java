import java.util.*;
import java.util.function.*;

public class Main {
  interface Holder<T> {
    T get(T old);
  }

  static class Text implements Function<String, Integer> {
    public Integer apply(String s) {
      return s.length();
    }
  }

  static void check(String name, Runnable r) {
    try {
      r.run();
      System.out.println(name + " ok");
    } catch (ClassCastException e) {
      System.out.println(name + " ClassCastException");
    } catch (NullPointerException e) {
      System.out.println(name + " NullPointerException " + e.getMessage());
    } catch (ArrayStoreException e) {
      System.out.println(name + " " + e.getMessage());
    }
  }

  public static void main(String[] args) {
    Function<String, Integer> length = s -> s.length();
    Function raw = length;
    check("raw argument", () -> raw.apply(5));
    check("raw null", () -> raw.apply(null));
    Function rawReference = (Function<String, Integer>) String::length;
    check("reference argument", () -> rawReference.apply(5));
    Function rawClass = new Text();
    check("class argument", () -> rawClass.apply(5));

    ArrayList<Integer> numbers = new ArrayList<>();
    ((ArrayList) numbers).add("text");
    check("unused element", () -> numbers.forEach(n -> { }));
    check("printed element", () -> numbers.forEach(n -> System.out.println(n)));
    check("printed by reference", () -> numbers.forEach(System.out::println));
    check("calculated element", () -> numbers.forEach(n -> System.out.println(n + 1)));
    Supplier<Integer> bad = () -> numbers.get(0);
    check("result", () -> {
      Integer i = bad.get();
    });
    check("unused result", () -> bad.get());

    Supplier<Integer> nothing = () -> null;
    check("unboxed result", () -> {
      int i = nothing.get();
    });
    IntSupplier unboxes = () -> nothing.get();
    check("unboxed inside", () -> unboxes.getAsInt());
    ToIntFunction<Integer> unboxesArgument = n -> n;
    check("unboxed argument", () -> unboxesArgument.applyAsInt(null));
    Function<Integer, Integer> plus = n -> n + 1;
    check("calculated null", () -> plus.apply(null));
    Predicate<String> nullPredicate = null;
    check("no function", () -> nullPredicate.test("a"));

    LongSupplier widened = () -> 'a';
    DoubleSupplier wider = () -> 7;
    Supplier<Object> boxed = () -> args.length == 0 ? 'c' : "s";
    Supplier<Long> boxedLong = () -> 5L;
    Holder<Object> holder = old -> old + "!";
    System.out.println(widened.getAsLong() + " " + wider.getAsDouble() + " " + boxed.get() + boxedLong.get() + holder.get(3));
    Supplier<Integer> small = () -> 127;
    Supplier<Integer> large = () -> 128;
    System.out.println((small.get() == small.get()) + " " + (large.get() == large.get()) + " " + large.get().equals(large.get()));
    Supplier<Number> number = () -> args.length == 0 ? 1 : 2.0;
    System.out.println(number.get());
    Function<Object, Object> self = o -> o;
    Object text = "same";
    System.out.println(self.apply(text) == text);
  }
}
