import java.util.*;

/** What can be done with a `Box<?>`, `Box<? extends Number>` or `Box<? super Integer>`. */
class Box<T> {
  T value;
  T[] all;
  Box<T> next;
  Box() { }
  Box(ArrayList<T> values) { value = values.get(0); }
  <S extends T> void put(S other) { if (other != null) value = other; }
  <S extends T> S same(S other) { return other; }
  <S extends T> S none() { return null; }
  <S extends T, R extends S> R second(S first, R second) { return second; }
}
class NumberBox<T extends Number> {
  T value;
  NumberBox<T> self() { return this; }
  <S extends T> void show(S other) { if (other != null) System.out.println(other.intValue()); }
  <S extends T> S none() { return null; }
}
class IntegerBox<T extends Integer> extends NumberBox<T> { }

public class Main {
  static <T> void printAll(ArrayList<T> list) { for (T value : list) System.out.println(value); }
  static <T> T first(ArrayList<T> list) { return list.get(0); }
  static <T> void swap(ArrayList<T> list) { T old = list.get(0); list.set(0, list.get(1)); list.set(1, old); }
  static <T> void add(ArrayList<T> list, T value) { list.add(value); }
  static <T extends Number> double sum(ArrayList<T> list) { double sum = 0; for (T n : list) sum += n.doubleValue(); return sum; }
  static <T extends Number> T valueOf(NumberBox<T> box) { return box.value; }
  static <T extends Number> NumberBox<T> same(NumberBox<T> box) { return box; }
  static <K, V> void entries(HashMap<K, V> map) {
    for (Map.Entry<K, V> entry : map.entrySet()) { K key = entry.getKey(); V value = entry.getValue(); System.out.println(key + "=" + value); }
  }
  static <T extends Number> void copy(Box<? super T> to, Box<? extends T> from, T start) { to.value = start; to.value = from.value; }

  public static void main(String[] args) {
    ArrayList<Integer> numbers = new ArrayList<>();
    numbers.add(1);
    numbers.add(2);
    ArrayList<?> unknown = numbers;
    ArrayList<? extends Number> some = numbers;
    ArrayList<? super Integer> upper = numbers;
    printAll(unknown);
    swap(unknown);
    printAll(some);
    Object object = first(unknown);
    Number number = first(some);
    System.out.println(object + " " + number + " " + sum(some));
    add(upper, 3);
    add(unknown, null);
    System.out.println(upper);
    HashMap<String, Integer> ages = new HashMap<>();
    ages.put("Ada", 36);
    HashMap<?, ? extends Number> map = ages;
    entries(map);
    Box<? extends Number> filled = new Box<>(some);
    System.out.println(filled.value);

    Box<? super Integer> box = new Box<Number>();
    box.put(3);
    box.put(null);
    Integer same = box.same(4);
    System.out.println(box.value + " " + same + " " + box.second(1, 2) + " " + box.none());
    box.value = args.length == 0 ? 5 : null;
    box.all = new Integer[2];
    box.all[1] = 6;
    System.out.println(box.value + " " + box.all[1]);
    Box<?> any = box;
    any.put(null);
    any.value = null;
    any.next = null;
    System.out.println(any.same(null) + " " + any.none() + " " + box.value);

    NumberBox<Integer> one = new NumberBox<>();
    one.value = 7;
    NumberBox<?> which = one;
    Number known = valueOf(which);
    NumberBox<?> again = same(same(which));
    NumberBox<? super Integer> above = one;
    above.show(8);
    Number least = above.value;
    System.out.println(known + " " + again.value.intValue() + " " + least + " " + valueOf(above) + " " + which.none());
    NumberBox<? extends Number> sameBox = which;
    IntegerBox<?> integers = new IntegerBox<Integer>();
    Integer missing = integers.self().value;
    System.out.println(sameBox.self().value.intValue() + " " + missing + " " + valueOf(integers));
    Box<Number> to = new Box<>();
    Box<Integer> from = new Box<>();
    from.value = 9;
    copy(to, from, 1);
    System.out.println(to.value);
  }
}
