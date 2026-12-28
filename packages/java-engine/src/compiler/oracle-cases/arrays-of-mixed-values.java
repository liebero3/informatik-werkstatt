import java.util.*;

/** An array for numbers and texts is an `Object[]` in Java, also next to a `Comparable[]`. */
enum Color { RED }

public class Main {
  static <T> T[] pack(T... values) { return values; }
  static void show(Object o) {
    System.out.println((o instanceof Comparable[]) + " " + (o instanceof Object[]) + " " + (o instanceof Integer[]));
  }

  static void before() {
    Comparable[] numbers = new Comparable[1];
    var mixed = pack(1, "a");
    System.out.println(numbers.length + " " + mixed.length + " " + mixed[1]);
  }
  static void after() {
    var mixed = pack(1, "a");
    Comparable<String>[] texts = new Comparable[] { "x" };
    System.out.println(texts[0].compareTo("x") + " " + mixed[0]);
  }
  static void chosen(int i) {
    Comparable[][] tables = new Comparable[2][1];
    var arrays = i == 0 ? new Integer[1] : new String[2];
    var packed = pack(new Integer[] { 1 }, new String[] { "a", "b" });
    System.out.println(tables.length + " " + arrays.length + " " + packed[1].length);
  }

  public static void main(String[] args) {
    before();
    after();
    chosen(0);
    chosen(1);
    show(pack(1, "a"));
    show(pack(Color.RED, "a"));
    show(pack(1, 2));
    show(new Comparable[1]);
  }
}
