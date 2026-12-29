import java.util.*;
import java.util.function.*;

public class Main {
  static class Full extends Exception {
    Full(String message) {
      super(message);
    }
  }

  interface Action {
    void run() throws Full;
  }

  interface Reader<T> {
    T read(String text) throws NumberFormatException;
  }

  static void open(int n) throws Full {
    if (n > 2) throw new Full("open " + n);
    System.out.println("opened " + n);
  }

  static void guarded(Action action) {
    try {
      action.run();
    } catch (Full e) {
      System.out.println("full: " + e.getMessage());
    } finally {
      System.out.println("done");
    }
  }

  static int depth(IntUnaryOperator f, int n) {
    try {
      return f.applyAsInt(n);
    } finally {
      System.out.print("<" + n + ">");
    }
  }

  static IntUnaryOperator recursive;

  public static void main(String[] args) throws Full {
    guarded(() -> open(1));
    guarded(() -> open(3));
    guarded(() -> {
      try {
        open(4);
      } finally {
        System.out.println("inner");
      }
    });
    Action direct = () -> {
      throw new Full("direct");
    };
    try {
      direct.run();
    } catch (Full e) {
      System.out.println(e);
    }

    ArrayList<Integer> numbers = new ArrayList<>();
    for (int i = 1; i <= 5; i++) numbers.add(i);
    try {
      numbers.forEach(n -> {
        try {
          if (n == 3) throw new IllegalStateException("three");
          System.out.print(n + " ");
        } finally {
          System.out.print("f" + n + " ");
        }
      });
    } catch (IllegalStateException e) {
      System.out.println(e.getMessage());
    }
    try {
      numbers.sort((a, b) -> a / (b - 3));
    } catch (ArithmeticException e) {
      System.out.println(e.getMessage() + " " + numbers);
    }
    int found = -1;
    for (Integer n : numbers) {
      Predicate<Integer> fits = x -> x * x > 10;
      if (fits.test(n)) {
        found = n;
        break;
      }
    }
    System.out.println(found);

    Reader<Integer> parse = Integer::parseInt;
    System.out.println(parse.read("12"));
    try {
      parse.read("x");
    } catch (NumberFormatException e) {
      System.out.println(e.getMessage());
    }

    recursive = n -> n == 0 ? 1 / n : depth(recursive, n - 1);
    try {
      depth(recursive, 3);
    } catch (ArithmeticException e) {
      System.out.println(e.getMessage());
    }
    Supplier<Integer> endless = () -> endlessly(1);
    try {
      endless.get();
    } catch (StackOverflowError e) {
      System.out.println("StackOverflowError");
    }
  }

  static int endlessly(int n) {
    IntUnaryOperator again = k -> endlessly(k + 1) + 1;
    return again.applyAsInt(n);
  }
}
