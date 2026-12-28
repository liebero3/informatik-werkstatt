import java.util.*;
import java.util.function.*;

/** The result of a call has a `?` in its type, like `ArrayList<? extends Animal>`, and goes on into another call. */
public class Main {
  interface Tag { default String tag() { return "tag"; } }
  static class Animal { public String toString() { return "Animal"; } }
  static class Dog extends Animal implements Tag { public String toString() { return "Dog"; } }
  static class Cat extends Animal implements Tag { public String toString() { return "Cat"; } }
  static class Box<T> {
    T value;
    Box(T value) { this.value = value; }
    T get() { return value; }
    void set(T value) { this.value = value; }
    Box<T> self() { return this; }
    public String toString() { return "Box " + value; }
  }
  static class Shelf {
    ArrayList<?> any = Main.listOf("any");
    ArrayList<? extends Animal> animals = Main.listOf(new Cat());
    ArrayList<?>[] both = { Main.listOf("one"), Main.listOf(2) };
  }

  static <T> T pick(T a, T b) { return b; }
  static <T> T same(T x) { return x; }
  static <T> T call(Supplier<T> s) { return s.get(); }
  static <T> T make(Supplier<? extends T> s) { return s.get(); }
  static <A, B> B run(A a, Function<A, B> f) { return f.apply(a); }
  static <T> Box<T> of(T x) { return new Box<>(x); }
  static <T> T open(Box<T> box) { return box.get(); }
  static <T> ArrayList<T> listOf(T x) { ArrayList<T> l = new ArrayList<>(); l.add(x); return l; }
  static <T> ArrayList<? extends T> view(ArrayList<T> l) { return l; }
  static <T> ArrayList<? extends T> viewOf(T x) { return listOf(x); }
  static <T> ArrayList<T> copy(ArrayList<? extends T> l) { ArrayList<T> all = new ArrayList<>(); for (T x : l) all.add(x); return all; }
  static ArrayList<?> plain() { return listOf("plain"); }

  static <T> String show(ArrayList<T> l) { return "list "; }
  static String show(Object o) { return "object "; }
  static <T> String order(Comparator<T> c) { return "comparator "; }
  static String order(Object o) { return "object "; }
  static <T extends Animal> String animals(ArrayList<T> l) { return "animals "; }
  static String animals(Object o) { return "object "; }
  static <T extends Tag> String tagged(T t) { return t.tag() + " "; }
  static String tagged(Object o) { return "object "; }

  static <T> int size(ArrayList<T> l) { return l.size(); }
  static <T> T first(ArrayList<T> l) { return l.get(0); }
  static <T> ArrayList<T> swap(ArrayList<T> l) { l.add(l.remove(0)); return l; }
  static <T> Comparator<T> back(Comparator<T> c) { return c.reversed(); }
  static <T> void renew(Box<T> box) { box.set(box.get()); }

  static ArrayList<String> strings = listOf("a");
  static ArrayList<Integer> ints = listOf(1);
  static ArrayList<Dog> dogs = listOf(new Dog());
  static ArrayList<Cat> cats = listOf(new Cat());
  static ArrayList<?> any = ints;
  static ArrayList<? extends Animal> some = dogs;
  static ArrayList<? super Dog> forDogs = listOf(new Animal());
  static Supplier<ArrayList<?>> anyList = () -> strings;
  static Supplier<ArrayList<? extends Animal>> someAnimals = () -> cats;
  static Comparator<String> byText = Comparator.naturalOrder();
  static Comparator<Integer> byNumber = Comparator.reverseOrder();

  static void choices() {
    System.out.println(show(pick(strings, ints)) + show(same(pick(strings, ints))) + show(call(anyList)) + show(make(() -> anyList.get()))
        + show(make(anyList::get)) + show(call(Main::plain)) + show(run(1, n -> anyList.get())));
    System.out.println(order(pick(byText, byNumber)) + order(back(pick(byText, byNumber))) + order(same(Comparator.nullsFirst(byText))));
    System.out.println(animals(pick(dogs, cats)) + animals(pick(dogs, strings)) + animals(call(someAnimals)) + animals(call(anyList))
        + animals(some) + animals(any) + animals(forDogs));
    System.out.println(tagged(pick(new Dog(), new Cat())) + tagged(same(pick(new Dog(), new Cat()))) + tagged(first(pick(dogs, strings))));
    System.out.println(animals(view(dogs)) + animals(view(copy(some))) + animals(viewOf(new Dog())) + animals(same(viewOf("a")))
        + show(view(view(copy(any)))));
  }

  static void results() {
    var list = same(pick(strings, ints));
    System.out.println(list + " " + of(pick(strings, ints)) + " " + swap(pick(strings, ints)) + " " + size(call(anyList)));
    Animal animal = first(pick(dogs, cats));
    Object object = first(swap(same(call(anyList))));
    System.out.println(animal + " " + object + " " + first(call(someAnimals)) + " " + open(of(pick(dogs, cats))).get(0));
    Dog dog = first(viewOf(new Dog()));
    System.out.println(dog + " " + size(view(copy(pick(dogs, cats)))) + " " + first(swap(view(copy(some)))));
    renew(same(call(() -> of(first(pick(strings, ints))))));
    Tag tag = same(pick(new Dog(), new Cat()));
    System.out.println(tag.tag());
  }

  static ArrayList<?> chosen(boolean isFirst) {
    if (isFirst) return swap(pick(strings, ints));
    return swap(same(isFirst ? any : call(anyList)));
  }

  static void places() {
    boolean yes = strings.size() == 1;
    int two = strings.size() + 1;
    Shelf shelf = new Shelf();
    System.out.println(show(yes ? pick(strings, ints) : any) + size(yes ? any : null) + " " + (yes ? first(some) : first(call(someAnimals))));
    System.out.println(show(switch (two) { case 1 -> any; default -> pick(strings, ints); })
        + first(same(switch (two) { case 2: yield call(someAnimals); default: yield some; })));
    System.out.println(chosen(true) + " " + chosen(false));
    Supplier<ArrayList<?>> later = () -> swap(pick(strings, ints));
    Function<Integer, Animal> at = n -> n == 1 ? first(pick(dogs, cats)) : first(some);
    System.out.println(show(later.get()) + size(later.get()) + " " + at.apply(1) + " " + at.apply(2));
    System.out.println(show(shelf.any) + size(swap(shelf.any)) + " " + first(same(shelf.animals)) + " " + first(shelf.both[1]) + " " + show(same(shelf.both[0])));
    System.out.println(first(pick(shelf.animals, dogs)) + " " + first(swap(same(pick(shelf.both[0], shelf.any)))));
    Box<ArrayList<? extends Animal>> box = of(pick(some, some));
    Box<? extends ArrayList<? extends Animal>> other = box;
    System.out.println(first(box.value) + " " + first(same(box.get())) + " " + first(other.get()) + " " + first(swap(other.self().value)));
    for (var x : pick(strings, ints)) System.out.println(x + " " + same(x));
    ArrayList<? extends Animal> assigned = same(swap(same(call(() -> make(() -> pick(dogs, cats))))));
    System.out.println(assigned + " " + size(same(swap(pick(assigned, same(call(someAnimals)))))));
  }

  static void changes() {
    Box<Integer> five = of(5);
    Box<? extends Integer> number = five;
    of(number.get()).set(7);
    Box<?> unknown = same(pick(five, of("a")));
    renew(unknown);
    renew(pick(unknown, unknown));
    ArrayList<? super Dog> dogsToo = same(forDogs);
    dogsToo.add(first(dogs));
    same(forDogs).add(new Dog());
    System.out.println(five + " " + unknown + " " + dogsToo.size() + " " + size(same(forDogs)));
  }

  public static void main(String[] args) {
    choices();
    results();
    places();
    changes();
  }
}
