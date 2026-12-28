import java.util.*;

/** At run time, an `Animal & Named` is only an `Animal`: Java checks whether it is `Named` where the program needs that. */
interface Base { default int based() { return 7; } }
interface Named extends Base { default int named() { return 42; } }
interface Tagged { int tag(); }
class Animal {
  int age = 5;
  int years() { return 3; }
}
class Hen extends Animal implements Named, Tagged, Iterable<String> {
  int extra = 9;
  public int tag() { return extra; }
  public Iterator<String> iterator() { return Main.texts("hen").iterator(); }
}
class Cow extends Animal implements Named, Tagged, Iterable<String> {
  public int tag() { return 2; }
  public Iterator<String> iterator() { return Main.texts("cow").iterator(); }
}
class Box<T> { T value; }

public class Main {
  static ArrayList<String> texts(String text) {
    ArrayList<String> list = new ArrayList<>();
    list.add(text);
    return list;
  }
  static <T> T pick(T a, T b) { return a; }
  static <T> T[] pack(T... values) { return values; }
  static <T> ArrayList<T> listOf(T a, T b) {
    ArrayList<T> list = new ArrayList<>();
    list.add(a);
    list.add(b);
    return list;
  }
  static void take(Named n) { System.out.print("taken "); }
  static void takeAll(Named... n) { System.out.print("all taken "); }
  static void takeAnimal(Animal a) { System.out.print("animal "); }
  static Named asNamed(Box<Hen> box, boolean first) {
    var x = first ? box.value : new Cow();
    return x;
  }

  static void use(int i, Box<Hen> box, boolean first) {
    var x = first ? box.value : new Cow();
    int one = first ? 1 : 0;
    System.out.print(i + " ");
    switch (i) {
      case 0 -> System.out.print(x.years() + x.age);
      case 1 -> System.out.print(x.named());
      case 2 -> System.out.print(x.based());
      case 3 -> System.out.print(x.tag());
      case 4 -> { Animal a = x; Object o = x; takeAnimal(x); System.out.print(o == a); }
      case 5 -> { Named n = x; System.out.print(n.named()); }
      case 6 -> { Named n = null; n = x; System.out.print("assigned"); }
      case 7 -> take(x);
      case 8 -> takeAll(new Hen(), x);
      case 9 -> System.out.print(asNamed(box, first).named());
      case 10 -> { for (String s : x) System.out.print(s); }
      case 11 -> { Named[] all = { x }; System.out.print(all.length); }
      case 12 -> { Named[] all = new Named[1]; all[0] = x; System.out.print(all.length); }
      case 13 -> { var all = pack(x, new Cow()); System.out.print(all[0].years()); System.out.print(all[0].named()); }
      case 14 -> { var all = pack(x, new Cow()); Named n = all[0]; System.out.print("read"); }
      case 15 -> { var all = pack(x, new Cow()); for (var y : all) { System.out.print(y.years()); System.out.print(y.tag()); } }
      case 16 -> { var list = listOf(x, new Cow()); System.out.print(list.get(0).years()); System.out.print(list.get(0).tag()); }
      case 17 -> { var list = listOf(x, new Cow()); for (var y : list) { System.out.print(y.years()); System.out.print(y.named()); } }
      case 18 -> { var list = listOf(x, new Cow()); for (Named y : list) System.out.print("in"); }
      case 19 -> { var y = x; System.out.print((y = x).years()); System.out.print((y = x).tag()); }
      case 20 -> { var y = first ? x : x; System.out.print("chosen "); Named n = first ? x : new Cow(); System.out.print("named"); }
      case 21 -> { var y = switch (one) { case 1 -> x; default -> new Cow(); }; System.out.print("var "); Named n = switch (one) { case 1 -> x; default -> new Cow(); }; System.out.print("named"); }
      case 22 -> { Box<Named> other = new Box<>(); other.value = x; System.out.print("stored"); }
      case 23 -> { var other = new Box<>(); other.value = x; System.out.print("stored"); }
      case 24 -> System.out.print(("" + x).equals("") + " " + x.equals(x) + " " + (x == null) + " " + (x instanceof Named));
      case 25 -> { Named n = (Named) x; System.out.print("cast"); }
      case 26 -> System.out.print((first ? box.value : new Cow()).named());
      case 27 -> System.out.print(pick(box.value, new Cow()).tag());
      case 28 -> { Named n = pick(box.value, new Cow()); System.out.print("named"); }
      case 29 -> { for (String s : pick(box.value, new Cow())) System.out.print(s); }
      case 30 -> { var all = pack(x, new Cow()); Named[] named = all; System.out.print(named.length); }
    }
  }

  public static void main(String[] args) {
    Animal[] values = { new Animal(), new Cow(), new Hen(), null };
    for (Animal value : values) {
      Box raw = new Box();
      raw.value = value;
      for (int i = 0; i <= 30; i++) {
        try {
          use(i, raw, true);
          System.out.println();
        } catch (ClassCastException e) {
          System.out.println(" ClassCastException");
        } catch (NullPointerException e) {
          System.out.println(" NullPointerException");
        }
      }
    }
  }
}
