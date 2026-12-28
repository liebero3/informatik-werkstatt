import java.util.ArrayList;
import java.util.HashMap;

class Iterator { String name = "own iterator"; }
class Iterable { String name = "own iterable"; }
class Comparable { String name = "own comparable"; }
class Collection { String name = "own collection"; }
class Set { String name = "own set"; }
class Map { static class Entry { String name = "own entry"; } }

class Words implements java.lang.Iterable<String> {
  ArrayList<String> words = new ArrayList<>();
  public java.util.Iterator<String> iterator() { return words.iterator(); }
}
class Card implements java.lang.Comparable<Card> {
  int value;
  Card(int value) { this.value = value; }
  public int compareTo(Card other) { return value - other.value; }
}

public class Main {
  static <T extends java.lang.Comparable<T>> T larger(T a, T b) { return a.compareTo(b) > 0 ? a : b; }

  public static void main(String[] args) {
    Words words = new Words();
    words.words.add("one");
    for (String word : words) System.out.println(word);
    java.util.Iterator<String> iterator = words.iterator();
    System.out.println(iterator.next() + iterator.hasNext());
    java.lang.Comparable<Card> card = new Card(3);
    System.out.println(card.compareTo(new Card(1)) + " " + (card instanceof java.lang.Comparable));
    System.out.println(larger(new Card(4), new Card(5)).value + larger("a", "b"));
    java.util.Map<String, Integer> map = new HashMap<>();
    map.put("a", 1);
    for (java.util.Map.Entry<String, Integer> entry : map.entrySet()) System.out.println(entry.getKey() + entry.getValue());
    java.util.Set<String> keys = map.keySet();
    java.util.Collection<Integer> values = map.values();
    System.out.println(keys.size() + values.size());
    System.out.println(new Iterator().name + new Iterable().name + new Comparable().name + new Collection().name + new Set().name + new Map.Entry().name);
  }
}
