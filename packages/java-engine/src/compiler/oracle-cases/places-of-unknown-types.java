import java.util.*;

/** What fits an `Outer<?>`, whatever the `?` stands for. */
class Box<T> { T value; }
class Outer<T> {
  ArrayList<T> own = new ArrayList<>();
  ArrayList<ArrayList<T>> lists = new ArrayList<>();
  ArrayList<? super ArrayList<T>> above = new ArrayList<>();
  ArrayList<ArrayList<? super T>> takers = new ArrayList<>();
  ArrayList<ArrayList<? extends T>> givers = new ArrayList<>();
  ArrayList<T[]> arrays = new ArrayList<>();
  Box<? super Box<? super T>> box = new Box<>();
  HashMap<String, ArrayList<T>> byName = new HashMap<>();
}

public class Main {
  static <E> void addTo(ArrayList<? super ArrayList<E>> lists) { lists.add(new ArrayList<E>()); }

  public static void main(String[] args) {
    Outer<Integer> numbers = new Outer<>();
    numbers.own.add(4);
    numbers.lists.add(numbers.own);
    numbers.byName.put("own", numbers.own);

    Outer<?> any = numbers;
    any.lists.add(null);
    any.lists.add(new ArrayList<>());
    any.takers.add(new ArrayList<Object>());
    any.box.value = new Box<Object>();
    any.byName.put("none", null);
    addTo(any.above);
    System.out.println(any.lists + " " + any.takers + " " + any.above + " " + any.byName.get("none"));
    for (var list : any.lists) System.out.println(list);
    for (var entry : any.byName.entrySet()) System.out.println(entry.getKey() + "=" + entry.getValue());
    System.out.println(any.lists.contains(new ArrayList<String>()) + " " + any.lists.indexOf(numbers.own));

    var above = any.above;
    above.add(null);
    above = new ArrayList<String>();
    System.out.println(above);

    Outer<? super Integer> takers = new Outer<Number>();
    takers.own.add(5);
    takers.arrays.add(new Integer[] { 6 });
    takers.takers.add(new ArrayList<Object>());
    takers.givers.add(numbers.own);
    var own = takers.own;
    own = new ArrayList<Object>();
    own.add(7);
    System.out.println(takers.own + " " + takers.arrays.get(0).length + " " + takers.givers + " " + own);

    Outer<? extends Number> givers = numbers;
    givers.takers.add(new ArrayList<Number>());
    Number first = givers.lists.get(0).get(0);
    System.out.println(first + " " + givers.takers);
  }
}
