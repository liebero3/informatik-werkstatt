import java.util.*;
import java.util.function.*;

/** Orders that are built from other orders, in every place where Java still knows the type. */
public class Main {
  record Person(String name, int age, double height) {
    int doubleAge() { return 2 * age; }
  }

  static final Comparator<Person> BY_NAME = Comparator.comparing(Person::name);
  static final Comparator<Person> BY_AGE = Comparator.nullsLast(Comparator.comparingInt(Person::age));

  static ArrayList<Person> people() {
    ArrayList<Person> list = new ArrayList<>();
    list.add(new Person("Mia", 16, 1.7));
    list.add(new Person("Ben", 15, 1.8));
    list.add(new Person("ada", 16, 1.6));
    list.add(new Person("Ben", 14, 1.75));
    list.add(new Person("Zoe", 15, 1.6));
    return list;
  }

  static ArrayList<String> words() {
    ArrayList<String> list = new ArrayList<>();
    for (String w : "Tor am See amsel ab Ab".split(" ")) list.add(w);
    return list;
  }

  static int number = 0;

  static void show(ArrayList<Person> list) {
    System.out.print(++number + ":");
    for (Person p : list) System.out.print(p == null ? " null" : " " + p.name() + p.age());
    System.out.println();
  }

  static void people(Comparator<Person> order) {
    ArrayList<Person> list = people();
    list.sort(order);
    show(list);
  }

  static void peopleAndNull(Comparator<? super Person> order) {
    ArrayList<Person> list = people();
    list.add(2, null);
    list.sort(order);
    show(list);
  }

  static void words(Comparator<String> order) {
    ArrayList<String> list = words();
    list.sort(order);
    System.out.println(++number + ": " + list);
  }

  static <T> T last(ArrayList<T> list, Comparator<? super T> order) {
    list.sort(order);
    return list.get(list.size() - 1);
  }

  static Comparator<Person> byHeight() {
    return Comparator.nullsFirst(Comparator.comparing(Person::height)).thenComparing(Person::name);
  }

  static Comparator<Person> onlyByHeight() {
    return Comparator.nullsFirst(Comparator.comparing(p -> p.height()));
  }

  public static void main(String[] args) {
    // With an argument that says for itself what it compares, more can follow.
    peopleAndNull(Comparator.nullsFirst(Comparator.comparing(Person::name)).thenComparing(Person::age));
    peopleAndNull(Comparator.nullsLast(Comparator.comparing(Person::name)).reversed());
    peopleAndNull(Comparator.nullsLast(Comparator.comparing((Person p) -> p.name())).thenComparing((a, b) -> a.age() - b.age()));
    peopleAndNull(Comparator.nullsFirst(Comparator.comparingInt(Person::age)).thenComparing(Comparator.comparing(Person::name)).reversed());
    peopleAndNull(Comparator.nullsFirst(Comparator.nullsLast(Comparator.comparingDouble(Person::height).reversed())).thenComparingInt(Person::age));
    people(Comparator.comparing(Person::name, String::compareToIgnoreCase).reversed().thenComparingInt(Person::doubleAge));
    people(Comparator.comparing(Person::name, Comparator.reverseOrder()).thenComparing(Person::age, Comparator.reverseOrder()));
    people(Comparator.comparing(Person::name, Comparator.nullsFirst(Comparator.naturalOrder())).thenComparing(p -> p.age()));
    people(Comparator.comparing(Person::name, Comparator.comparing(String::length)).thenComparing(BY_NAME));
    people(Comparator.comparing(Person::name, Comparator.nullsLast(Comparator.comparing(String::toLowerCase))).reversed());
    people(Comparator.comparingInt((Person p) -> -p.age()).thenComparing(p -> p.name(), (a, b) -> b.compareTo(a)));
    people(Comparator.<Person, Double>comparing(p -> p.height()).reversed().thenComparing(Comparator.comparing(p -> p.name())));
    words(Comparator.nullsLast(Comparator.comparing(String::length)).reversed());
    words(Comparator.nullsFirst(Comparator.comparing((String s) -> s.length())).reversed().thenComparing(Comparator.naturalOrder()));
    words(Comparator.comparing(String::length).thenComparing(Comparator.reverseOrder()));
    words(Comparator.comparing(String::length).thenComparing(Function.identity()));
    words(Comparator.comparing(s -> s.toLowerCase()));
    words(Comparator.comparing(String::length).thenComparing(Function.identity(), Comparator.comparing(s -> s.toLowerCase())));
    people(BY_AGE.thenComparing(Function.identity(), (a, b) -> b.name().compareTo(a.name())));
    words(Comparator.comparing(Function.identity()));
    words(Comparator.nullsFirst(Comparator.reverseOrder()));
    words(Comparator.<String>naturalOrder().reversed().reversed());
    words(((Comparator<String>) Comparator.<String>naturalOrder()).reversed());

    // As the value of a variable, a field, a return value or a cast.
    var chain = Comparator.nullsFirst(Comparator.comparing(Person::name));
    Comparator<Person> longer = chain.thenComparing(Person::age);
    peopleAndNull(longer);
    peopleAndNull(chain.reversed());
    var typed = Comparator.nullsLast(Comparator.comparingInt((Person p) -> p.age())).thenComparing(Person::name);
    peopleAndNull(typed);
    var plain = Comparator.comparing(Person::age);
    people(plain.thenComparing(Person::name).reversed());
    people(BY_NAME.thenComparing(BY_AGE).reversed());
    people(byHeight());
    peopleAndNull(onlyByHeight());
    people((Comparator<Person>) Comparator.comparing((Person p) -> p.height()));
    Supplier<Comparator<Person>> source = () -> Comparator.nullsFirst(Comparator.comparing(Person::name)).reversed();
    peopleAndNull(source.get());
    boolean yes = number > 0;
    people(yes ? Comparator.comparing(Person::age) : Comparator.comparing(Person::name));
    people(yes ? Comparator.comparing(p -> p.age()) : BY_NAME);
    people(switch (number % 1) { case 0 -> Comparator.comparing(p -> p.name().length() * p.age()); default -> BY_NAME; });

    // As the argument of a generic method, with and without a call that follows.
    System.out.println(BinaryOperator.minBy(Comparator.comparing(String::length)).apply("aaa", "b"));
    System.out.println(BinaryOperator.maxBy(Comparator.nullsFirst(Comparator.comparing(String::length))).apply("aaa", "b"));
    System.out.println(BinaryOperator.maxBy(Comparator.comparing(Person::age).thenComparing(Person::name)).apply(people().get(0), people().get(2)));
    BinaryOperator<String> shorter = BinaryOperator.minBy(Comparator.comparing(s -> s.length()));
    System.out.println(shorter.apply("abc", "de"));
    BinaryOperator<Integer> larger = BinaryOperator.maxBy(Comparator.naturalOrder());
    System.out.println(larger.andThen(x -> "largest: " + x).apply(3, 8));
    var smaller = BinaryOperator.minBy(Comparator.comparing(Person::height));
    System.out.println(smaller.apply(people().get(0), people().get(1)).name());
    System.out.println(last(people(), Comparator.comparing(p -> p.height())));
    System.out.println(last(people(), Comparator.comparing(Person::height).thenComparing(Person::name)).name());
    System.out.println(last(words(), Comparator.nullsFirst(Comparator.naturalOrder())).length());
    System.out.println(Comparator.comparing(Person::name).compare(people().get(0), people().get(1)) > 0);
    System.out.println(Comparator.nullsFirst(Comparator.comparing(String::length)).compare(null, "a"));

    HashMap<String, Integer> points = new HashMap<>();
    for (String w : words()) points.put(w, w.length());
    ArrayList<Map.Entry<String, Integer>> entries = new ArrayList<>();
    for (Map.Entry<String, Integer> e : points.entrySet()) entries.add(e);
    entries.sort(Map.Entry.<String, Integer>comparingByValue().reversed().thenComparing(Map.Entry.comparingByKey()));
    System.out.println(entries);
    entries.sort(Map.Entry.comparingByKey(Comparator.nullsFirst(Comparator.comparing(String::length)).thenComparing(Comparator.reverseOrder())));
    System.out.println(entries);
    entries.sort(Comparator.comparing(Map.Entry::getKey));
    System.out.println(entries);
  }
}
