import java.util.*;

public class Main {
  public static void main(String[] args) {
    HashMap<String, Integer> m = new HashMap<>();
    m.put("Anna", 3);
    m.put("Ben", 5);
    m.put("Zoe", 7);
    m.put(null, null);
    m.put("Cem", 200);
    for (String k : m.keySet()) System.out.print(k + "=" + m.get(k) + " ");
    System.out.println();
    for (Integer v : m.values()) System.out.print(v + " ");
    System.out.println();
    for (Map.Entry<String, Integer> e : m.entrySet()) System.out.print(e.getKey() + "->" + e.getValue() + " " + e + ";");
    System.out.println();
    for (var e : m.entrySet()) if (e.getValue() != null) e.setValue(e.getValue() + 1);
    System.out.println(m);
    m.remove(null);
    int s = 0;
    for (int v : m.values()) s += v;
    System.out.println(s);
    System.out.println(m.keySet() + " " + m.values() + " " + m.entrySet() + m.keySet().size() + m.keySet().contains("Ben") + m.values().contains(6) + m.values().contains(5));
    System.out.println(m.keySet().hashCode() + " " + m.entrySet().hashCode() + " " + m.hashCode() + (m.keySet() == m.keySet()));
    HashMap<String, Integer> n = new HashMap<>();
    n.put("Anna", 4);
    n.put("Ben", 6);
    System.out.println(n.keySet().equals(m.keySet()) + " " + n.entrySet().equals(m.entrySet()));
    n.put("Zoe", 8);
    n.put("Cem", 201);
    System.out.println(n.keySet().equals(m.keySet()) + " " + n.entrySet().equals(m.entrySet()) + n.equals(m) + n.values().equals(m.values()));
    try { for (String k : m.keySet()) if (k.equals("Ben")) m.remove(k); } catch (ConcurrentModificationException e) {
      System.out.println(e + " " + m);
    }
    try { for (String k : m.keySet()) m.put(k + "x", 1); } catch (ConcurrentModificationException e) {
      System.out.println(e + " " + m);
    }
    for (String k : m.keySet()) m.put(k, 1);
    System.out.println(m);
    try { m.keySet().add("q"); } catch (UnsupportedOperationException e) { System.out.println(e); }
    Set<String> ks = m.keySet();
    System.out.println(ks.remove("Zoe") + " " + ks.remove("Zoe") + ks + m);
    Collection<Integer> vs = m.values();
    System.out.println(vs.remove(1) + " " + m.size() + vs.size() + vs.isEmpty());
    Iterator<Map.Entry<String,Integer>> it = m.entrySet().iterator();
    it.next();
    it.remove();
    try { it.remove(); } catch (IllegalStateException e) { System.out.println(e); }
    System.out.println(m);
    vs.clear();
    System.out.println(m + " " + ks);
    try { it.next(); } catch (RuntimeException e) { System.out.println(e); }
    Map<Integer, String> im = new HashMap<>();
    for (int i = 40; i > 0; i -= 3) im.put(i, "n" + i);
    for (int k : im.keySet()) System.out.print(k + im.get(k) + " ");
    System.out.println(im instanceof HashMap);
    Map<Character, Integer> hc = new HashMap<>();
    for (char c : "hallo welt".toCharArray()) hc.put(c, hc.getOrDefault(c, 0) + 1);
    System.out.println(hc);
    for (Map.Entry<Character, Integer> e : hc.entrySet()) {
      char c = e.getKey();
      int a = e.getValue();
      System.out.print(c + a + " ");
    }
    System.out.println();
  }
}
