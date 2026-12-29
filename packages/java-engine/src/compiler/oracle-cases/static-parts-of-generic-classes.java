import java.util.*;

/** What static code, inner classes and arrays may do inside of a generic class. */
class Chain<T> {
  static int created = 1;
  static final Chain<String> WORDS = new Chain<>();
  static { created = 5; }

  class Node {
    T value;
    Node next;
    Node(T value) { this.value = value; }
    // `Node` alone would be `Chain<T>.Node`, which no object knows at run time.
    boolean isSame(Object other) { return other instanceof Chain.Node && ((Chain.Node) other).value == value; }
  }
  class Marked extends Node { Marked(T value) { super(value); } }
  static class Pair<T> { T left; Pair(T left) { this.left = left; } T get() { return left; } }
  static class Problem extends Exception { Problem(String text) { super(text); } }
  enum Color { RED, GREEN }
  record Place(int row) { }
  interface Visitor<T> { T visit(int n); }

  Node first;
  Node[] nodes = new Chain.Node[2];
  Color[] colors = { Color.RED };
  Place[] places = new Place[] { new Place(3) };
  Visitor<T>[] visitors = new Visitor[1];
  Pair<?>[] pairs = new Pair<?>[] { new Pair<>("p"), new Pair<>(2) };
  Pair<? extends Object>[] others = new Pair<? extends Object>[1];

  void add(T value) {
    Node node = value == null ? new Node(value) : new Marked(value);
    node.next = first;
    first = node;
    nodes[0] = node;
    if (node instanceof Marked) System.out.println("marked " + node.isSame(node) + node.isSame("x"));
  }
  Node[] list(Node... all) { return all; }
  String text() { return "" + first.value + first.next.value; }
  void fail() throws Problem { throw new Problem("chain"); }

  static <T> Pair<T> pair(T value) { T copy = value; return new Pair<T>(copy); }
  static Chain<String> words(String... words) {
    Chain<String> chain = new Chain<>();
    for (String word : words) chain.add(word);
    created++;
    return chain;
  }
}

public class Main {
  public static void main(String[] args) {
    Chain<String> chain = Chain.words("a", "b");
    System.out.println(chain.text() + Chain.created);
    System.out.println(chain.list(chain.first, chain.first.next).length);
    System.out.println(chain.places[0] + " " + chain.colors[0] + chain.visitors.length + chain.pairs[1].get() + chain.others.length);
    System.out.println(Chain.pair("word").get().length());
    try { Chain.WORDS.fail(); } catch (Chain.Problem e) { System.out.println(e.getMessage()); }
  }
}
