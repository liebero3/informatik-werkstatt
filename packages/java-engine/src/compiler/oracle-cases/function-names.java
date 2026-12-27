import java.util.*;
import java.util.function.*;

/** Names that mean something else in front of `::`, and calls whose limits choose the method. */
public class Main {
  record Person(String name) { }
  static class Box<T> {
    T content;
    T get() { return content; }
  }
  static class Long {
    static String parseLong(String s) { return "own " + s; }
    public String toString() { return "own long"; }
  }
  static class Base {
    String name() { return "base"; }
  }
  static class Derived extends Base {
    String name() { return "derived"; }
    Supplier<String> above() { return super::name; }
    Supplier<String> aboveInLambda() { return () -> super.name(); }
  }

  interface TextList { ArrayList<String> get(); }
  interface NumberList { ArrayList<Integer> get(); }

  static int String = 5;

  static <T extends Number> ArrayList<T> numbers() { return new ArrayList<>(); }
  static void take(TextList l) { System.out.println("texts"); }
  static void take(NumberList l) { System.out.println("numbers " + l.get().size()); }
  static void order(Supplier<Comparator<Person>> s) { System.out.println("persons"); }
  static void order(Runnable r) { System.out.println("runnable"); }
  static void compare(Supplier<Comparator<Person>> s) { System.out.println("persons"); }
  static void compare(Callback s) { System.out.println("texts " + s.get().compare("a", "b")); }
  interface Callback { Comparator<String> get(); }

  public static void main(String[] args) {
    Person Person = new Person("a");
    Function<String, Person> create = Person::new;
    System.out.println(create.apply("b") + " " + Person.name());
    Supplier<String> empty = String::new;
    System.out.println("[" + empty.get() + "] " + String);
    int Box = 1;
    Supplier<Box<String>> boxes = Box::new;
    System.out.println(boxes.get().get() + " " + Box);

    Function<String, String> own = Long::parseLong;
    System.out.println(own.apply("3") + " " + new Long());
    ArrayList<Integer> list = new ArrayList<>();
    for (int i = 0; i < 4; i++) list.add(i * 7 % 5);
    list.sort(Comparator.comparingLong(x -> -x));
    System.out.println(list);

    System.out.println(new Derived().above().get() + " " + new Derived().aboveInLambda().get());

    Function<Integer, Integer> whole = Math::round;
    DoubleToLongFunction rounded = Math::round;
    System.out.println(whole.apply(16777217) + " " + rounded.applyAsLong(2.5));

    take(() -> numbers());
    order(() -> Comparator.naturalOrder().toString());
    compare(() -> Comparator.naturalOrder());
  }
}
