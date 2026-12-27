import java.util.*;

/** What is known about `?` from the declaration of the class, and what `instanceof` can tell from it. */
class ListBox<T extends ArrayList<String>> { T list; }
class Items<T extends Iterable<String>> { T items; }
class Row<A, B extends ArrayList<A>> { A head; B list; }
class Same<A extends Number, B extends A> { A first; B second; }
class NumBox<T extends Number> {
  T value;
  ArrayList<T> all = new ArrayList<>();
  ArrayList<? extends T> get() { return all; }
  ArrayList<? super T> into() { return all; }
}
class Box<T> { T v; }
class Open<A> extends Box<ArrayList<? extends A>> { }
class Lists<A> extends Box<ArrayList<A>> { Lists(ArrayList<A> v) { this.v = v; } }

class Chain<T> {
  class Node {
    T value;
    Node(T value) { this.value = value; }
  }
  Node first;
  Chain(T value) { first = new Node(value); }
}

public class Main {
  static <E> E pick(E a, E b) { return b; }
  static <E> ArrayList<E> both(E a, E b) { ArrayList<E> list = new ArrayList<>(); list.add(a); list.add(b); return list; }
  static void take(ListBox<? extends ArrayList<String>> box) { System.out.println(box.list.size()); }

  public static void main(String[] args) {
    ListBox<ArrayList<String>> strings = new ListBox<>();
    strings.list = new ArrayList<>();
    strings.list.add("word");
    ListBox<?> someBox = strings;
    String word = someBox.list.get(0);
    System.out.println(word.length());
    for (String s : someBox.list) System.out.println(s.toUpperCase());
    take(someBox);
    ArrayList<ListBox<?>> boxes = new ArrayList<>();
    boxes.add(strings);
    ArrayList<ListBox<? extends ArrayList<String>>> sameBoxes = boxes;
    System.out.println(sameBoxes.size());

    Items<ArrayList<String>> items = new Items<>();
    items.items = strings.list;
    Items<?> someItems = items;
    for (String s : someItems.items) System.out.println(s);

    Row<String, ArrayList<String>> row = new Row<>();
    row.list = strings.list;
    Row<String, ?> someRow = row;
    String head = someRow.list.get(0);
    System.out.println(head);
    Same<Number, Integer> same = new Same<>();
    same.second = 4;
    Same<Number, ?> someSame = same;
    Number second = someSame.second;
    System.out.println(second);

    NumBox<Integer> seven = new NumBox<>();
    seven.all.add(7);
    NumBox<? super Integer> above = seven;
    ArrayList<? extends Number> list = above.get();
    Number number = above.get().get(0);
    above.value = 5;
    above.into().add(8);
    Number value = above.value;
    System.out.println(list.size() + " " + number + " " + value + " " + seven.all);

    Box<ArrayList<? extends String>> open = new Open<String>();
    System.out.println(open instanceof Open<String>);
    Box<ArrayList<String>> known = new Lists<String>(strings.list);
    if (known instanceof Lists<String> l) System.out.println(l.v.get(0));

    Chain<String> texts = new Chain<>("a");
    Chain<Integer> numbers = new Chain<>(42);
    Object object = pick(texts.first, numbers.first);
    var node = pick(texts.first, numbers.first);
    Chain<?>.Node some = pick(texts.first, numbers.first);
    System.out.println((object == some) + " " + (node == some) + " " + some.value);
    for (Object o : both(texts.first, numbers.first)) System.out.println(o != null);
  }
}
