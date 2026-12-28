import java.util.*;

/** What the `T` of a class stands for in its inner classes, seen from outside of the class. */
class Chain<T> implements Iterable<T> {
  class Node {
    T value;
    Node next;
    Node() { }
    Node(T value) { this.value = value; }
    T get() { return value; }
    Node set(T value) { this.value = value; return this; }
  }
  class Marked extends Node {
    int mark;
    Marked(T value, int mark) { super(value); this.mark = mark; }
  }
  class Walk implements Iterator<T> {
    Node at;
    Walk(Node at) { this.at = at; }
    public boolean hasNext() { return at != null; }
    public T next() { T value = at.value; at = at.next; return value; }
  }

  Node first;

  Chain<T> add(T value) { Node node = new Node(value); node.next = first; first = node; return this; }
  Node getFirst() { return first; }
  void setFirst(Node node) { first = node; }
  T valueOf(Node node) { return node.value; }
  Node[] all() { Node[] nodes = (Node[]) new Chain.Node[2]; nodes[0] = first; nodes[1] = first.next; return nodes; }
  Marked mark(T value) { Marked node = new Marked(value, 7); node.next = first; first = node; return node; }
  public Walk iterator() { return new Walk(first); }
  static int sum(Chain<Integer> chain) { int sum = 0; for (var n = chain.first; n != null; n = n.next) sum += n.value; return sum; }
}

/** `Node` is a `Chain<String>.Node` here. `Later` comes behind it on purpose. */
class Names extends Later {
  Node last = new Node("last");
  int letters() { int sum = 0; for (Node n = first; n != null; n = n.next) sum += n.value.length(); return sum; }
  @Override void setFirst(Node node) { System.out.println("first " + node.value.toUpperCase()); super.setFirst(node); }
}
class Later extends Chain<String> { }
class Turned<A, B> extends Chain<B> { A extra; Node top() { return first; } }
class Plain extends Chain {
  Object fill() { first = new Node(); first.value = 3; Node node = first; node.value = "any"; return node.value; }
}

class Table<K> {
  class Cell<V> {
    K key;
    V value;
    Cell<V> below;
    Cell(K key, V value) { this.key = key; this.value = value; }
    <W> Cell<W> with(W other) { return new Cell<>(key, other); }
  }
  static class Entry<V> { V value; Entry(V value) { this.value = value; } }
  Cell<Integer> count;
  Entry<K> entry;
  <V> Cell<V> cell(K key, V value) { count = new Cell<>(key, 1); entry = new Entry<>(key); return new Cell<V>(key, value); }
}

class Sorted<T extends Comparable<T>> { T value; Sorted(T value) { this.value = value; } }
class Zoo<T extends Number> { ArrayList<T> list = new ArrayList<>(); Table<T> table = new Table<>(); }

public class Main {
  static void show(Object value) { System.out.println("Object " + value); }
  static void show(String value) { System.out.println("String " + value); }
  static void show(int value) { System.out.println("int " + value); }
  static void about(Chain<String>.Node node) { System.out.println("node " + node.value.length()); }
  static void about(Chain<Integer> chain) { System.out.println("chain " + chain.first.value); }
  static <E> E value(Chain<E>.Node node) { return node.value; }
  static <E> Chain<E>.Node first(Chain<E> chain) { return chain.first; }
  static <E extends Comparable<E>> void order(Sorted<E> sorted) { System.out.println(sorted.value.compareTo(sorted.value)); }

  public static void main(String[] args) {
    Chain<String> words = new Chain<String>().add("one").add("two");
    Chain<Integer> numbers = new Chain<Integer>().add(3).add(4);

    // Reading, writing and calling
    String text = words.first.value;
    int number = numbers.first.next.value;
    words.first.value = "changed";
    numbers.first.value += 10;
    numbers.first.next.value++;
    show(text);
    show(number);
    show(words.first.get());
    show(numbers.first.value);
    show(words.getFirst().next.set("x").value.length());
    show(words.valueOf(words.first));
    show(Chain.sum(numbers));
    about(words.first);
    about(numbers);
    show(value(words.first));
    show(first(numbers).value);

    // Variables and loops
    var node = words.first;
    node.next.value += "!";
    while (node != null) { String s = node.value; show(s); node = node.next; }
    for (var n : words.all()) show(n.value.charAt(0) + "");
    for (Chain<String>.Node n : words.all()) show(n.value);
    for (String s : words) show(s);
    show(words.iterator().next());
    boolean isEmpty = args.length == 0;
    show((isEmpty ? words.first : words.first.next).value);
    show(isEmpty ? numbers.first.value : 0);

    // Written types
    Chain<String>.Node typed = words.first;
    typed.value = "typed";
    show(words.first.value);
    Chain<String>.Node marked = words.mark("marked");
    if (marked instanceof Chain<String>.Marked m) show(m.value.length() + m.mark);
    Chain<Chain<String>> nested = new Chain<Chain<String>>().add(words);
    Chain<Chain<String>>.Node outer = nested.first;
    show(outer.value.first.value);
    ArrayList<Chain<String>.Node> list = new ArrayList<>();
    list.add(words.first);
    show(list.get(0).value);

    // Without type arguments and with unknown ones
    Chain.Node raw = words.first;
    Object any = raw.value;
    show(any);
    Chain untyped = numbers;
    show(untyped.first.value);
    untyped.first.value = "wrong";
    try { int broken = numbers.first.value; show(broken); } catch (ClassCastException e) { System.out.println("no number"); }
    numbers.first.value = 5;
    Chain<?> unknown = words;
    show(unknown.first.value);
    Chain<? extends Number> some = numbers;
    show(some.first.value.intValue());
    Chain<? super Integer> above = numbers;
    above.first.value = 6;
    Chain<? extends Number>.Node someNode = numbers.first;
    show(someNode.next.value.intValue());

    // Inherited
    Names names = new Names();
    names.add("ab").add("cde");
    show(names.letters());
    names.setFirst(names.last);
    show(names.first.value);
    names.last.value = "z";
    show(names.last.get());
    names.last = words.first;
    show(names.last.value);
    Turned<Integer, String> turned = new Turned<>();
    turned.add("turned");
    show(turned.top().value);
    show(new Plain().fill());

    // Inner classes with type parameters of their own, and static ones
    Table<String> table = new Table<>();
    Table<String>.Cell<Double> cell = table.cell("key", 2.5);
    show(cell.key);
    show(cell.value);
    show(cell.with(4).value);
    show(cell.with(4).key);
    table.count.value += 1;
    show(table.count.value);
    show(table.entry.value);
    cell.below = table.cell("below", 1.5);
    show(cell.below.key);

    // The unknown type behind a `?`
    Sorted<?> sorted = new Sorted<>(3);
    order(sorted);
    Zoo<? extends Number> zoo = new Zoo<Integer>();
    zoo.list = new ArrayList<>();
    zoo.table = new Table<>();
    zoo.table.entry = null;
    show(zoo.list.size());
    ArrayList<Zoo<?>> zoos = new ArrayList<>();
    ArrayList<Zoo<? extends Number>> same = zoos;
    same.add(zoo);
    show(zoos.size());
  }
}
