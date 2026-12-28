import java.util.*;

/** Prints which elements `sort` compares and in which order, shortened to a checksum for long lists. */
public class Main {
  static int seed = 1;
  static int trace = 0;
  static int questions = 0;

  static int random(int bound) {
    seed = seed * 1103515245 + 12345;
    return (seed >>> 8) % bound;
  }

  record Item(int key, int number) implements Comparable<Item> {
    public int compareTo(Item other) {
      Main.note(number, other.number);
      return Integer.compare(key, other.key);
    }

    public String toString() {
      return key + "." + number;
    }
  }

  static void note(int a, int b) {
    questions++;
    trace = trace * 31 + a * 7 + b;
  }

  /** A list with sorted, reversed and random stretches. */
  static ArrayList<Item> list(int size, int keys) {
    ArrayList<Item> result = new ArrayList<>();
    while (result.size() < size) {
      int length = 1 + random(size / 2 + 1);
      int kind = random(4);
      int key = random(keys);
      for (int i = 0; i < length && result.size() < size; i++) {
        if (kind == 0) key = key + random(2);
        else if (kind == 1) key = key - 1;
        else if (kind == 2) key = random(keys);
        result.add(new Item(key, result.size()));
      }
    }
    return result;
  }

  static void show(String name, ArrayList<Item> items) {
    int order = 0;
    for (Item item : items) order = order * 31 + item.number();
    System.out.println(name + " " + items.size() + ": " + questions + " " + trace + " " + order);
    questions = 0;
    trace = 0;
  }

  public static void main(String[] args) {
    ArrayList<Item> few = list(6, 5);
    System.out.println(few);
    few.sort((a, b) -> {
      System.out.print(a + "?" + b + " ");
      return a.key() - b.key();
    });
    System.out.println(few);
    questions = 0;
    trace = 0;
    for (int size : new int[] {0, 1, 2, 3, 7, 31, 32, 33, 65, 150}) {
      for (int keys : new int[] {3, 1000}) {
        ArrayList<Item> items = list(size, keys);
        items.sort(null);
        show("natural", items);
        items = list(size, keys);
        items.sort((a, b) -> {
          Main.note(a.number(), b.number());
          return b.key() - a.key();
        });
        show("down", items);
      }
    }
    int failures = 0;
    for (int i = 0; i < 12; i++) {
      ArrayList<Item> items = list(80 + i, 50);
      try {
        items.sort((a, b) -> {
          Main.note(a.number(), b.number());
          return random(3) - 1;
        });
        show("random answers", items);
      } catch (IllegalArgumentException e) {
        failures++;
        System.out.println(e.getMessage());
      }
    }
    System.out.println(failures);
  }
}
