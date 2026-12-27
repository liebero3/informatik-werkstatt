import java.util.ArrayList;
import java.util.HashMap;

/** With raw types and `T...`, only the place of an argument tells whether Java checks its class. */
public class Main {
  static class Box<T> {
    T value;
    Box(T value) { this.value = value; }
    void set(T value) { this.value = value; }
    <U> void both(U other, T value) { }
  }

  static <T> T[] make(T... xs) { return xs; }
  static <T> T[] objects(T a, T b) { return make(a, b); }
  static <T> T id(T x) { return x; }
  static <T> void eat(T x) { }
  static <T extends Comparable<T>> void eatComparable(T x) { }
  static <T> void eatArray(T[] x) { }
  static <T> void eatAll(T... x) { }
  static <T> void eatTwo(T a, T b) { }
  static void show(Object x) { }

  static void run(int k) {
    ArrayList numbers = new ArrayList();
    numbers.add(1);
    ArrayList<String> names = numbers;
    Box rawBox = new Box(1);
    Box<String> wrongBox = rawBox;
    Box<String> box = new Box<>("x");
    Box<Object> any = new Box<>(1);
    ArrayList<Object> all = new ArrayList<>();
    HashMap<String, Integer> map = new HashMap<>();
    switch (k) {
      case 0: show(names.get(0)); break;
      case 1: eat(names.get(0)); break;
      case 2: Main.<Object>eat(names.get(0)); break;
      case 3: eat(wrongBox.value); break;
      case 4: box.set(names.get(0)); break;
      case 5: rawBox.set(names.get(0)); break;
      case 6: any.set(names.get(0)); break;
      case 7: box.both(names.get(0), null); break;
      case 8: box.<Object>both(names.get(0), null); break;
      case 9: eatComparable(names.get(0)); break;
      case 10: eatAll(names.get(0)); break;
      case 11: eatAll(names.get(0), 1); break;
      case 12: eatTwo(names.get(0), "a"); break;
      case 13: eatTwo(names.get(0), 1); break;
      case 14: names.add(names.get(0)); break;
      case 15: all.add(names.get(0)); break;
      case 16: map.put(names.get(0), 1); break;
      case 17: map.get(names.get(0)); break;
      case 18: names.contains(names.get(0)); break;
      case 19: eat((names.get(0))); break;
      case 20: eat(k == 20 ? names.get(0) : "x"); break;
      case 21: eat(id(names.get(0))); break;
      case 22: new Box<>(names.get(0)); break;
      case 23: new Box<Object>(names.get(0)); break;
      case 24: show(objects(1, 2)); break;
      case 25: eat(objects(1, 2)); break;
      case 26: eatArray(objects(1, 2)); break;
      case 27: eatAll(objects(1, 2)); break;
      case 28: Main.<Object[]>eat(objects(1, 2)); break;
      case 29: all.add(objects(1, 2)); break;
    }
  }

  public static void main(String[] args) {
    for (int k = 0; k < 30; k++) {
      try {
        run(k);
        System.out.println(k + " fits");
      } catch (ClassCastException e) {
        System.out.println(k + " " + e.getMessage());
      }
    }
  }
}
