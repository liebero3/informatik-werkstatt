import java.util.*;
import java.util.function.*;

/** Functions for objects whose exact type is unknown: `ArrayList<? extends Animal>`, `HashMap<String, ?>`. */
public class Main {
  static class Animal {
    String name;
    int age;
    Animal(String name, int age) { this.name = name; this.age = age; }
    public String toString() { return name + age; }
  }
  static class Dog extends Animal {
    Dog(String name, int age) { super(name, age); }
  }
  static class Box<T extends Animal> {
    T content;
    Box(T content) { this.content = content; }
    T get() { return content; }
    void put(T other) { content = other; }
    void give(Consumer<? super T> c) { c.accept(content); }
  }

  static class Herd<T extends Animal> implements Iterable<T> {
    private final ArrayList<T> members;
    Herd(ArrayList<T> members) { this.members = members; }
    public Iterator<T> iterator() { return members.iterator(); }
  }

  static <T> void swap(ArrayList<T> list) {
    T first = list.get(0);
    list.set(0, list.get(1));
    list.set(1, first);
  }
  static <T> T same(T value) { return value; }
  static <T> void change(ArrayList<T> list, UnaryOperator<T> f) { list.replaceAll(f); }
  static <T> void copy(ArrayList<? extends T> from, ArrayList<? super T> to) { from.forEach(x -> to.add(x)); }

  public static void main(String[] args) {
    ArrayList<Dog> dogs = new ArrayList<>();
    dogs.add(new Dog("Rex", 3));
    dogs.add(new Dog("Bello", 5));
    ArrayList<? extends Animal> animals = dogs;
    animals.forEach(a -> { a.age++; System.out.println(a.name.length() + a.age); });
    animals.replaceAll(a -> { a.name += "!"; return a; });
    animals.replaceAll(UnaryOperator.identity());
    animals.replaceAll(a -> a.age > 5 ? null : a);
    System.out.println(dogs);
    animals.removeIf(a -> a == null);
    dogs.add(new Dog("Ada", 1));
    animals.sort(Comparator.comparing(a -> a.name));
    System.out.println(animals);
    animals.sort((a, b) -> b.name.compareTo(a.name));
    swap(animals);
    swap(same(animals));
    change(animals, a -> a);
    System.out.println(animals);
    var again = same(animals);
    again.get(0).age = 9;
    for (var a : again) System.out.println(a);

    ArrayList<Object> things = new ArrayList<>();
    copy(animals, things);
    ArrayList<? super Dog> places = things;
    places.add(new Dog("Neu", 0));
    places.replaceAll(p -> p.toString().length() > 4 ? p : new Dog("Kurz", 2));
    places.forEach(p -> System.out.print(p + " "));
    System.out.println(places.size());

    Box<? extends Animal> box = new Box<Dog>(dogs.get(0));
    box.content.age++;
    box.give(a -> a.age *= 2);
    System.out.println(box.get());
    box.put(null);
    Box<? super Dog> open = new Box<Animal>(new Animal("Tier", 1));
    open.put(new Dog("Hund", 2));
    open.content = new Dog(open.get().name, 4);
    open.give(a -> System.out.println(a.name + a.age));

    Herd<?> herd = new Herd<Dog>(dogs);
    for (Animal a : herd) System.out.println(a.name);
    herd.iterator().next().age = 7;
    herd.forEach(a -> { if (a instanceof Dog d) System.out.println(d.age); });
    System.out.println(((Dog) herd.iterator().next()).age);

    HashMap<String, Integer> counts = new HashMap<>();
    counts.put("a", 1);
    HashMap<String, ? extends Integer> known = counts;
    known.forEach((k, v) -> System.out.println(k + (v + 1)));
    known.entrySet().forEach(e -> { e.setValue(e.getValue()); System.out.println(e); });
    known.computeIfPresent("a", (k, v) -> v > 5 ? v : null);
    System.out.println(known);

    Function<? super String, ? extends Integer> length = s -> s.length();
    System.out.println(length.andThen(x -> x * 2).apply("abc") + length.apply("a"));
    Predicate<? super String> p = s -> s != null;
    System.out.println(p.and(s -> s.hashCode() > 0).test("a"));
    ArrayList<? extends Supplier<? extends Integer>> makers = new ArrayList<Supplier<Integer>>();
    System.out.println(makers.size());

    ArrayList<? super ArrayList<String>> lists = new ArrayList<Object>();
    lists.add(new ArrayList<>());
    lists.add(lists.size() > 0 ? new ArrayList<>() : null);
    Function<? super ArrayList<String>, Integer> size = l -> l.size();
    System.out.println(lists + " " + size.apply(new ArrayList<>()));
  }
}
