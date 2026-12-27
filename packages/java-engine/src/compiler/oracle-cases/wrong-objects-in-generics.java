import java.util.*;

/** Unchecked casts and raw types let objects of a wrong class in: Java notices where it needs the right one. */
class Box<T> {
  T value;
  T[] all;
  Box(T value) { this.value = value; }
  T get() { return value; }
}
class Label<T> extends Box<String> {
  T own;
  Label(T own) { super("label"); this.own = own; }
  T getOwn() { return own; }
}
class Pair<A, B> extends Box<A> {
  B second;
  Pair(A first, B second) { super(first); this.second = second; }
  B getSecond() { return second; }
}
class Animal {
  static int legs = 4;
  String name = "animal";
  public String toString() { return name; }
}
class Dog extends Animal { int age = 3; }
class Cat extends Animal { String color = "red"; }

public class Main {
  interface Use { void run(); }

  static class Uses {
    Box<String> plain = new Label<Integer>(42);
    Label<String> label = (Label<String>) plain;
    Box<String> first = new Pair<String, Dog>("x", new Dog());
    Pair<String, Cat> pair = (Pair<String, Cat>) first;
    Box<String> text = new Box<>("a");
    Box raw = text;
    Box<Integer> number = raw;

    void use(int i) {
      raw.value = 5;
      switch (i) {
        case 0 -> { String s = label.getOwn(); System.out.println(s.length()); }
        case 1 -> System.out.println(label.own + "!");
        case 2 -> System.out.println(pair.getSecond().color);
        case 3 -> { Cat cat = pair.second; System.out.println(cat.color); }
        case 4 -> System.out.println(pair.getSecond());
        case 5 -> System.out.println("" + pair.second + String.valueOf(pair.getSecond()));
        case 6 -> System.out.println(pair.second.legs);
        case 7 -> { text.value += "!"; System.out.println(text.value); }
        case 8 -> { text.value += 1; System.out.println(text.value); }
        case 9 -> { text.value = text.value + "!"; System.out.println(text.value); }
        case 10 -> { text.value = label.getOwn(); System.out.println("done"); }
        case 11 -> { String s = text.value = label.getOwn(); System.out.println(s); }
        case 12 -> { Object o = text.value = label.getOwn(); System.out.println(o); }
        case 13 -> { raw.value = "five"; Object o = i > 0 ? number.value : null; System.out.println(o); }
        case 14 -> { Object o = i > 0 ? text.value : null; System.out.println(o); }
        case 15 -> { raw.all = new Integer[] { 1 }; text.all[0] += "!"; System.out.println("done"); }
        case 16 -> { raw.value = "five"; number.value++; System.out.println("done"); }
        default -> { raw.value = "five"; number.value += 1; System.out.println("done"); }
      }
    }
  }

  public static void main(String[] args) {
    for (int i = 0; i < 18; i++) {
      System.out.print(i + ": ");
      try {
        new Uses().use(i);
      } catch (ClassCastException e) {
        System.out.println("ClassCastException");
      }
    }
  }
}
