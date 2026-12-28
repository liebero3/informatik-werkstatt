import java.util.*;
import java.util.function.*;

/** What comparators and sorting say about `null`, and where `nullsFirst` and `nullsLast` put it. */
public class Main {
  record Person(String name) { }

  static void attempt(Runnable r) {
    try { r.run(); } catch (RuntimeException e) { System.out.println(e); }
  }

  static ArrayList<String> words(String text) {
    ArrayList<String> result = new ArrayList<>();
    for (String word : text.split(" ")) result.add(word.equals("-") ? null : word);
    return result;
  }

  static int sign(int n) { return n < 0 ? -1 : n > 0 ? 1 : 0; }

  static void table(String name, Comparator<String> c) {
    String[] values = {null, "b", "aa", "a"};
    StringBuilder line = new StringBuilder(name);
    for (String a : values) {
      for (String b : values) {
        try { line.append(' ').append(sign(c.compare(a, b))); } catch (NullPointerException e) { line.append(" N"); }
      }
    }
    System.out.println(line);
  }

  public static void main(String[] args) {
    for (String text : new String[] {"a -", "- a", "- -", "b a -", "b a z - c", "a b - c"}) {
      attempt(() -> words(text).sort(null));
      attempt(() -> words(text).sort(Comparator.naturalOrder()));
    }
    attempt(() -> {
      ArrayList<Integer> numbers = new ArrayList<>();
      for (int i = 0; i < 50; i++) numbers.add(i == 40 ? null : i * 7 % 50);
      numbers.sort(null);
    });
    attempt(() -> Comparator.<String>naturalOrder().compare(null, "a"));
    attempt(() -> Comparator.<String>naturalOrder().compare("a", null));
    attempt(() -> Comparator.<String>reverseOrder().compare("a", null));
    attempt(() -> Comparator.<String>naturalOrder().reversed().compare(null, "a"));
    attempt(() -> Comparator.comparing(Person::name).compare(new Person(null), new Person("a")));
    attempt(() -> Comparator.comparing(Person::name).compare(new Person("a"), new Person(null)));
    attempt(() -> Comparator.comparing(Person::name).compare(null, new Person("a")));
    attempt(() -> Map.Entry.<String, String>comparingByKey().compare(null, null));
    attempt(() -> new ArrayList<String>().forEach(null));

    Comparator<String> first = Comparator.nullsFirst(Comparator.comparing(String::length));
    Comparator<String> last = Comparator.nullsLast(null);
    table("first", first);
    table("last", last);
    table("first reversed", first.reversed());
    table("last reversed", last.reversed());
    table("first twice reversed", first.reversed().reversed());
    table("first, then natural", first.reversed().thenComparing(Comparator.naturalOrder()));
    table("last, then natural", last.thenComparing(Comparator.naturalOrder()).reversed());
    table("last reversed, then reverse", last.reversed().thenComparing(Comparator.reverseOrder()));
  }
}
