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
    Box<ArrayList<String>> texts = raw;
    Box<Dog> dog = new Box<>(new Dog());
    Box<Dog> otherDog = new Box<>(new Dog());
    Box rawDog = dog;
    Box rawOtherDog = otherDog;

    void use(int i) {
      raw.value = 5;
      rawDog.value = new Cat();
      rawOtherDog.value = new Cat();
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
        case 17 -> System.out.println("" + (dog.value = otherDog.value));
        case 18 -> System.out.println("" + (i > 0 ? dog.value : null));
        case 19 -> System.out.println("" + (i > 0 ? dog.value : new Dog()));
        case 20 -> System.out.println("" + switch (i) { case 20 -> dog.value; default -> null; });
        case 21 -> { dog.value = i > 0 ? otherDog.value : null; System.out.println("" + dog.value); }
        case 22 -> { Object o = (dog.value = otherDog.value); System.out.println(o); }
        case 23 -> { Object o = (Object) (i > 0 ? dog.value : null); System.out.println(o); }
        case 24 -> { raw.value = new Dog(); System.out.println(number.value); System.out.println(String.valueOf(number.get()) + number.value); }
        case 25 -> { raw.value = new Dog(); text.value += "!"; System.out.println(text.value); }
        case 26 -> { raw.value = new Dog(); System.out.println("" + text.value + (text.get()) + ("x" + number.value)); }
        case 27 -> System.out.println(String.format("%s %s", dog.value, dog.get()));
        case 28 -> { raw.value = new Dog(); System.out.println(String.format("%s|%s", number.value, i)); System.out.printf("%s%n", number.get()); }
        case 29 -> { raw.value = new ArrayList<String>(); String s = "x"; s += number.value; System.out.println(s + String.join("-", "a", "" + number.value)); }
        case 30 -> { raw.value = new Dog(); System.out.println(texts.value + "!"); }
        case 31 -> { raw.value = new Dog(); System.out.println(String.format("%s", text.value)); }
        case 32 -> { raw.value = null; System.out.println(number.value + String.format("%s", number.value) + text.value); }
        case 33 -> { raw.value = new Dog(); System.out.println(number.value.equals(5)); }
        case 34 -> { raw.value = new Dog(); System.out.println(number.value.hashCode()); }
        case 35 -> { raw.value = new Dog(); System.out.println(number.value.compareTo(5)); }
        case 36 -> { raw.value = new Dog(); System.out.println(number.value.toString()); }
        default -> { raw.value = "five"; number.value += 1; System.out.println("done"); }
      }
    }
  }

  public static void main(String[] args) {
    for (int i = 0; i < 38; i++) {
      System.out.print(i + ": ");
      try {
        new Uses().use(i);
      } catch (ClassCastException e) {
        System.out.println("ClassCastException");
      }
    }
  }
}
