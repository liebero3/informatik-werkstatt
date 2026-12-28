import java.util.*;
import java.util.function.*;

public class Main {
  static ArrayList<Integer> list(int... values) {
    ArrayList<Integer> result = new ArrayList<>();
    for (int v : values) result.add(v);
    return result;
  }

  static void check(String name, ArrayList<Integer> list, Runnable r) {
    try {
      r.run();
      System.out.print(name);
    } catch (ConcurrentModificationException e) {
      System.out.print(name + " ConcurrentModificationException");
    } catch (NullPointerException e) {
      System.out.print(name + " NullPointerException");
    } catch (IllegalStateException e) {
      System.out.print(name + " " + e.getMessage());
    }
    System.out.println(" " + list);
  }

  public static void main(String[] args) {
    ArrayList<Integer> a = list(5, 3, 8, 1);
    a.forEach(x -> System.out.print(x + " "));
    a.forEach(System.out::print);
    System.out.println();
    System.out.println(a.removeIf(x -> x > 4) + " " + a + " " + a.removeIf(x -> x > 4));
    a.replaceAll(x -> x * 10);
    System.out.println(a);
    System.out.println(a.removeIf(x -> true) + " " + a.size());
    a.forEach(x -> System.out.println("never"));

    ArrayList<Integer> b = list(1, 2, 3, 4);
    check("forEach adds", b, () -> b.forEach(x -> {
      if (x == 2) b.add(9);
    }));
    check("forEach sets", b, () -> b.forEach(x -> b.set(0, x)));
    check("removeIf adds", b, () -> b.removeIf(x -> b.add(7)));
    ArrayList<Integer> c = list(1, 2, 3, 4);
    check("removeIf throws", c, () -> c.removeIf(x -> {
      if (x == 3) throw new IllegalStateException("three");
      return true;
    }));
    check("replaceAll throws", c, () -> c.replaceAll(x -> {
      if (x == 3) throw new IllegalStateException("three");
      return x + 10;
    }));
    check("replaceAll adds", c, () -> c.replaceAll(x -> {
      c.add(0);
      return x;
    }));
    ArrayList<Integer> d = list(4, 3, 2, 1);
    check("sort adds", d, () -> d.sort((x, y) -> {
      if (d.size() == 4) d.add(0);
      return x - y;
    }));
    check("sort throws", d, () -> d.sort((x, y) -> {
      if (x == 0) throw new IllegalStateException("zero");
      return x - y;
    }));
    check("loop with sort", d, () -> {
      for (Integer x : d) d.sort(null);
    });
    check("loop with replaceAll", d, () -> {
      for (Integer x : d) d.replaceAll(y -> y);
    });
    check("loop with removeIf without match", d, () -> {
      for (Integer x : d) d.removeIf(y -> false);
    });
    check("forEach null", d, () -> d.forEach(null));
    check("removeIf null", d, () -> d.removeIf(null));
    check("replaceAll null", d, () -> d.replaceAll(null));

    Iterator<Integer> it = d.iterator();
    it.next();
    it.forEachRemaining(x -> System.out.print(x + ";"));
    System.out.println(it.hasNext());
    ArrayList<String> texts = new ArrayList<>();
    texts.add(null);
    texts.add("x");
    texts.replaceAll(s -> s + "!");
    texts.forEach(System.out::println);
    ArrayList<Integer> many = new ArrayList<>();
    for (int i = 0; i < 100; i++) many.add(i);
    System.out.println(many.removeIf(i -> i % 7 != 0) + " " + many);
    Collection<Integer> seen = many;
    System.out.println(seen.removeIf(i -> i > 50) + " " + many);
  }
}
