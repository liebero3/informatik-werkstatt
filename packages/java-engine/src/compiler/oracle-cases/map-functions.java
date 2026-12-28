import java.util.*;
import java.util.function.*;

public class Main {
  static void check(String name, HashMap<String, Integer> map, Runnable r) {
    try {
      r.run();
      System.out.print(name);
    } catch (ConcurrentModificationException e) {
      System.out.print(name + " ConcurrentModificationException");
    } catch (NullPointerException e) {
      System.out.print(name + " NullPointerException");
    }
    System.out.println(" " + map);
  }

  public static void main(String[] args) {
    HashMap<String, Integer> count = new HashMap<>();
    for (String word : "a b a c b a".split(" ")) count.merge(word, 1, Integer::sum);
    System.out.println(count);
    count.forEach((word, n) -> System.out.print(word + "=" + n + " "));
    System.out.println();
    System.out.println(count.computeIfAbsent("d", k -> k.length()) + " " + count.computeIfAbsent("a", k -> 99) + " " + count.computeIfAbsent("e", k -> null) + count);
    System.out.println(count.computeIfPresent("a", (k, v) -> v * 2) + " " + count.computeIfPresent("x", (k, v) -> 1) + " " + count.computeIfPresent("b", (k, v) -> null) + count);
    System.out.println(count.compute("n", (k, v) -> v == null ? 1 : v + 1) + " " + count.compute("n", (k, v) -> v + 1) + " " + count.compute("n", (k, v) -> null) + count);
    System.out.println(count.merge("a", 1, (old, plus) -> null) + " " + count.merge("z", 5, (old, plus) -> old) + count);
    count.replaceAll((k, v) -> v + k.length());
    System.out.println(count);

    HashMap<Integer, ArrayList<String>> byLength = new HashMap<>();
    for (String word : "eins zwei drei vier acht neunzehn".split(" ")) byLength.computeIfAbsent(word.length(), n -> new ArrayList<>()).add(word);
    System.out.println(byLength);

    count.put("null", null);
    System.out.println(count.computeIfAbsent("null", k -> 3) + " " + count.merge("null", 4, Integer::sum));
    count.keySet().removeIf(k -> k.equals("z"));
    count.values().removeIf(v -> v > 6);
    System.out.println(count);
    count.entrySet().forEach(e -> e.setValue(e.getValue() + 100));
    count.keySet().forEach(System.out::println);
    count.values().forEach(v -> System.out.println(v));
    System.out.println(count.entrySet().removeIf(e -> e.getKey().equals("d")) + " " + count);

    HashMap<String, Integer> m = new HashMap<>();
    m.put("a", 1);
    m.put("b", 2);
    check("forEach puts", m, () -> m.forEach((k, v) -> m.put(k + k, v)));
    check("forEach replaces", m, () -> m.forEach((k, v) -> m.put(k, v + 1)));
    check("computeIfAbsent puts", m, () -> m.computeIfAbsent("new", k -> m.put("other", 1)));
    check("compute removes", m, () -> m.compute("a", (k, v) -> m.remove("b")));
    check("merge null value", m, () -> m.merge("a", null, (x, y) -> x));
    check("merge null function", m, () -> m.merge("a", 1, null));
    check("forEach null", m, () -> m.forEach(null));
    check("keys puts", m, () -> m.keySet().forEach(k -> m.put(k + "!", 0)));

    ArrayList<Map.Entry<String, Integer>> entries = new ArrayList<>();
    HashMap<String, Integer> points = new HashMap<>();
    points.put("Mia", 3);
    points.put("Ben", 7);
    points.put("Ada", 3);
    for (Map.Entry<String, Integer> e : points.entrySet()) entries.add(e);
    entries.sort(Map.Entry.comparingByValue());
    System.out.println(entries.get(2).getKey());
    entries.sort(Map.Entry.comparingByKey());
    System.out.println(entries);
    entries.sort(Map.Entry.<String, Integer>comparingByValue().reversed().thenComparing(Map.Entry.comparingByKey()));
    System.out.println(entries);
    entries.sort(Comparator.comparing(Map.Entry::getKey));
    System.out.println(entries);
  }
}
