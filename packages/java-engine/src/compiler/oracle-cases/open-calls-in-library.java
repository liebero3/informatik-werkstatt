import java.util.ArrayList;

/** Calls whose type follows only from their place, as arguments of library methods, indexes and sizes. */
public class Main {
  static Object value;
  static <T> T any() { return (T) value; }
  static <T> T id(T x) { return x; }
  static <T extends Number> T number() { return (T) value; }
  static <T extends Integer> T whole() { return (T) (Integer) 1; }
  static <T extends Character> T sign() { return (T) (Character) 'b'; }
  static <T extends String> T text() { return (T) "hi"; }
  static <T extends ArrayList<String>> T texts() { ArrayList<String> l = new ArrayList<>(); l.add("p"); l.add("q"); return (T) l; }
  static <T> ArrayList<T> open() { return (ArrayList<T>) texts(); }
  static <T extends Main> T nothing() { return null; }

  static void f(long x) { System.out.println("long " + x); }
  static void f(Object x) { System.out.println("Object " + x); }

  static void library(int step) {
    String s = "aAbc";
    boolean yes = value != null;
    switch (step) {
      case 0: System.out.println(Integer.valueOf(number()) + s.indexOf(number()) + s.charAt(number()) + s.substring(number())); break;
      case 1: System.out.println(Character.isDigit(number())); break;
      case 2: System.out.println(Double.valueOf(number())); break;
      case 3: System.out.println(Double.valueOf(any())); break;
      case 4: System.out.println(Math.max(number(), 2) + Math.abs(whole()) + Math.max(sign(), 3)); break;
      case 5: System.out.println(Math.sqrt(any())); break;
      case 6: System.out.println(Integer.parseInt(any())); break;
      case 7: System.out.println(Character.isLetter(sign()) + " " + s.indexOf(sign()) + Character.toUpperCase(sign()) + Integer.valueOf(sign())); break;
      case 8: System.out.println(String.join(any(), "a", "b") + String.join(",", any(), "b") + String.join(",", yes ? any() : "b", text())); break;
      case 9: System.out.println(String.join("-", texts()) + String.join("-", open())); break;
      case 10: if (!(value instanceof Object[])) System.out.println(String.format(text(), "a") + String.format("%s %s", 1, any()) + String.format("%s", yes ? any() : "b")); break;
      case 11: System.out.println(String.format("%s", any())); break;
      case 12: System.out.printf("%s%n", number()); break;
      case 13: System.out.println(new String(text()) + new String(yes ? text() : "b") + new StringBuilder(text()).append(text())); break;
      case 14: System.out.println(String.valueOf(id(null) == null) + String.valueOf(nothing()).length()); break;
    }
  }

  static void places(int step) {
    int[] a = { 3, 4, 5 };
    switch (step) {
      case 0: a[number()] += 3; a[any()]++; System.out.println(a[number()] + " " + a[whole()] + new int[any()].length + new int[number()][any()].length); break;
      case 1: System.out.println(new int[sign()].length); break;
      case 2: System.out.println(a[value == null ? 0 : any()]); break;
      case 3: long l = whole(); double d = sign(); d += whole(); System.out.println(l + " " + d); break;
      case 4: f(whole()); f(sign()); f(number()); break;
    }
  }

  public static void main(String[] args) {
    Object[] values = { 1, 2.5, "x", new Object[] { "y" }, null };
    for (Object x : values) {
      value = x;
      System.out.println("-- " + (x instanceof Object[] ? "Array" : x));
      for (int step = 0; step < 20; step++) {
        System.out.print(step + ": ");
        try {
          if (step < 15) library(step); else places(step - 15);
        } catch (ClassCastException e) {
          System.out.println("falsche Klasse");
        } catch (NullPointerException e) {
          System.out.println("null");
        } catch (NumberFormatException e) {
          System.out.println("keine Zahl");
        }
      }
    }
  }
}
