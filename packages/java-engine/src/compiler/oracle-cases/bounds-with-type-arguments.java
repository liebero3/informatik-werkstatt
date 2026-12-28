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
class NumberLists<A extends ArrayList<B>, B extends Number> { A list; B value; }
class ListsOfLists<A extends ArrayList<B>, B extends ArrayList<C>, C extends Number> { A list; }
class Nested<A extends ArrayList<ArrayList<B>>, B extends Number> { A list; }
class Sorted<A extends ArrayList<B>, B extends Comparable<B>> { A list; }
class Tree<T extends ArrayList<T>> { T children; }
class Both<N extends ArrayList<E>, E extends ArrayList<N>> { N node; E edge; }
class Trees extends ArrayList<Trees> { }
class Nodes extends ArrayList<Edges> { }
class Edges extends ArrayList<Nodes> { }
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
  static <E extends Comparable<E>> E max(ArrayList<E> list) {
    E best = list.get(0);
    for (E e : list) if (e.compareTo(best) > 0) best = e;
    return best;
  }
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

    NumberLists<ArrayList<Integer>, Integer> two = new NumberLists<>();
    two.list = new ArrayList<>();
    two.list.add(7);
    two.value = 8;
    NumberLists<?, ?> someTwo = two;
    Number inner = someTwo.list.get(0);
    int whole = someTwo.list.get(0).intValue() + someTwo.value.intValue();
    for (Number n : someTwo.list) System.out.println(n + " " + inner + " " + whole);
    NumberLists<? extends Object, ? extends Integer> someInts = two;
    Integer exact = someInts.value;
    ArrayList<? extends Number> read = someInts.list;
    NumberLists<? extends ArrayList<?>, ?> someLists = two;
    Number still = someLists.list.get(0);
    System.out.println(exact + " " + read + " " + still);

    ListsOfLists<ArrayList<ArrayList<Integer>>, ArrayList<Integer>, Integer> three = new ListsOfLists<>();
    three.list = new ArrayList<>();
    three.list.add(two.list);
    ListsOfLists<?, ?, ?> someThree = three;
    Number deep = someThree.list.get(0).get(0);
    Nested<ArrayList<ArrayList<Integer>>, Integer> nested = new Nested<>();
    nested.list = three.list;
    Nested<?, ?> someNested = nested;
    Number deeper = someNested.list.get(0).get(0);
    HashMap<ArrayList<ArrayList<Integer>>, String> names = new HashMap<>();
    names.put(three.list, "lists");
    System.out.println(deep + " " + deeper + " " + names.get(nested.list));

    // `var` takes other lists of numbers, too, whatever `?` stands for.
    var numbersOf = someTwo.list;
    numbersOf = new ArrayList<Double>();
    var above2 = above.all;
    above2 = both(1, 2);
    above2 = new ArrayList<Long>();
    var lists = someThree.list;
    lists = new ArrayList<ArrayList<Double>>();
    var pairOf = new NumBox<?>[] { seven }[0].all;
    pairOf = new ArrayList<Number>();
    Number sum = above2.size() + lists.size() + pairOf.size();
    for (var inside : someThree.list) { System.out.println(inside.get(0)); inside = new ArrayList<Double>(); sum = inside.size(); }
    System.out.println(numbersOf.size() + " " + sum);
    NumBox<? super Number> exactly = new NumBox<Number>();
    ArrayList<Number> all = exactly.all;
    exactly.all = new ArrayList<Number>();
    System.out.println(all.size());

    Sorted<ArrayList<String>, String> sorted = new Sorted<>();
    sorted.list = both("pear", "zebra");
    Sorted<?, ?> someSorted = sorted;
    System.out.println(max(someSorted.list));

    Tree<Trees> tree = new Tree<>();
    tree.children = new Trees();
    tree.children.add(new Trees());
    Tree<?> someTree = tree;
    System.out.println(someTree.children.get(0).size());
    var children = someTree.children;
    children = new ArrayList<Integer>();
    System.out.println(children.size());
    Both<Nodes, Edges> graph = new Both<>();
    graph.node = new Nodes();
    graph.node.add(new Edges());
    graph.node.get(0).add(new Nodes());
    Both<?, ?> someGraph = graph;
    System.out.println(someGraph.node.get(0).get(0).size() + " " + someGraph.node.size());

    Chain<String> texts = new Chain<>("a");
    Chain<Integer> numbers = new Chain<>(42);
    Object object = pick(texts.first, numbers.first);
    var node = pick(texts.first, numbers.first);
    Chain<?>.Node some = pick(texts.first, numbers.first);
    System.out.println((object == some) + " " + (node == some) + " " + some.value);
    for (Object o : both(texts.first, numbers.first)) System.out.println(o != null);
  }
}
