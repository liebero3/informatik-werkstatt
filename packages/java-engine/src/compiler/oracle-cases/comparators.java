import java.util.*;
import java.util.function.*;

public class Main {
  record Person(String name, int age, double height) { }

  static ArrayList<Person> people() {
    ArrayList<Person> result = new ArrayList<>();
    result.add(new Person("Mia", 16, 1.7));
    result.add(new Person("Ben", 15, 1.8));
    result.add(new Person("Ada", 16, 1.6));
    result.add(new Person("Ben", 14, 1.75));
    result.add(new Person("Zoe", 15, 1.6));
    return result;
  }

  static void show(String title, Comparator<Person> order) {
    ArrayList<Person> list = people();
    list.sort(order);
    System.out.print(title + ":");
    for (Person p : list) System.out.print(" " + p.name() + p.age());
    System.out.println();
  }

  static void check(String name, Runnable r) {
    try {
      r.run();
      System.out.println(name + " ok");
    } catch (NullPointerException e) {
      System.out.println(name + " NullPointerException");
    } catch (ClassCastException e) {
      System.out.println(name + " ClassCastException");
    }
  }

  public static void main(String[] args) {
    show("name", Comparator.comparing(Person::name));
    show("name lambda", Comparator.comparing(p -> p.name()));
    show("name, age", Comparator.comparing(Person::name).thenComparing(Person::age));
    show("age down", Comparator.comparing(Person::age, Comparator.reverseOrder()));
    show("age down, name", Comparator.comparingInt(Person::age).reversed().thenComparing(Person::name));
    show("height", Comparator.comparingDouble(Person::height).thenComparingInt(p -> p.age()));
    show("long", Comparator.comparingLong(p -> -p.age()));
    show("all down", Comparator.comparing(Person::name).thenComparing(Comparator.comparing(Person::age)).reversed());
    show("then", ((Comparator<Person>) (a, b) -> 0).thenComparing(Person::name, (a, b) -> b.compareTo(a)));
    show("typed", Comparator.comparing((Person p) -> p.name().length()).reversed().thenComparingDouble(Person::height));

    ArrayList<String> words = new ArrayList<>();
    for (String w : "Tor am See Tür amsel ab".split(" ")) words.add(w);
    words.sort(null);
    System.out.println(words);
    words.sort(Comparator.reverseOrder());
    System.out.println(words);
    words.sort(String::compareToIgnoreCase);
    System.out.println(words);
    words.sort(Comparator.comparing(String::length).thenComparing(Comparator.naturalOrder()));
    System.out.println(words);
    words.set(2, null);
    words.sort(Comparator.nullsFirst(Comparator.naturalOrder()));
    System.out.println(words);
    words.sort(Comparator.nullsLast(Comparator.comparing(String::length)));
    System.out.println(words);
    words.sort(Comparator.nullsLast(Comparator.<String>naturalOrder()).reversed());
    System.out.println(words);
    check("natural with null", () -> words.sort(null));
    check("key of null", () -> words.sort(Comparator.comparing(String::length)));
    check("comparing null", () -> Comparator.comparing(null));
    check("nulls only", () -> Comparator.nullsFirst(null).compare(1, 2));

    Comparator<Integer> up = Comparator.naturalOrder();
    System.out.println(up.compare(1, 2) + " " + up.reversed().compare(1, 2) + " " + up.reversed().reversed().compare(1, 2));
    System.out.println((up == Comparator.<Integer>naturalOrder()) + " " + (up.reversed() == Comparator.<Integer>reverseOrder()));
    ArrayList mixed = new ArrayList();
    mixed.add(1);
    mixed.add("a");
    check("mixed", () -> mixed.sort(null));
  }
}
