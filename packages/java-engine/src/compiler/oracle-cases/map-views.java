import java.util.*;

public class Main {
  static Set<String> menge(HashMap<String, Integer> m) { return m.keySet(); }
  static int sum(Collection<Integer> c) {
    int s = 0;
    for (int x : c) s += x;
    return s;
  }
  static String alle(Iterable<?> it) {
    String s = "";
    for (Object o : it) s += o + ",";
    return s;
  }
  static <T> ArrayList<T> kopie(Collection<? extends T> c) {
    ArrayList<T> l = new ArrayList<>();
    for (T t : c) l.add(t);
    return l;
  }
  public static void main(String[] args) {
    HashMap<String, Integer> m = new HashMap<>();
    m.put("a", 1);
    m.put("b", 2);
    System.out.println(menge(m).contains("a") + " " + sum(m.values()) + alle(m.keySet()) + alle(m.entrySet()));
    ArrayList<Integer> l = new ArrayList<>();
    l.add(5);
    System.out.println(sum(l) + alle(l) + kopie(m.keySet()) + kopie(l));
    Collection<Integer> c = l;
    c.add(7);
    c.remove(5);
    System.out.println(c + " " + c.size() + c.isEmpty() + c.contains(7));
    for (Iterator<Integer> i = c.iterator(); i.hasNext(); ) if (i.next() == 7) i.remove();
    System.out.println(l);
  }
}
