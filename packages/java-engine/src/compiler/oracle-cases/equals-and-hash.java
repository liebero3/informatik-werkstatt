import java.util.*;

record Punkt(int x, Integer y, Double d, String s, Character c, Boolean b, Long l) { }
enum Farbe { ROT, BLAU }
public class Main {
  public static void main(String[] args) {
    Punkt p = new Punkt(1, 2, 3.5, "a", 'x', true, 5L), q = new Punkt(1, 2, 3.5, "a", 'x', true, 5L);
    System.out.println(p + " " + p.equals(q) + (p.hashCode() == q.hashCode()) + p.hashCode());
    HashMap<Object, Integer> m = new HashMap<>();
    m.put(1, 1);
    m.put(1L, 2);
    m.put(1.0, 3);
    m.put('1', 4);
    m.put("1", 5);
    m.put(true, 6);
    m.put(p, 7);
    System.out.println(m.get(1) + "" + m.get(1L) + m.get(1.0) + m.get('1') + m.get("1") + m.get(true) + m.get(q) + m.size());
    HashMap<Farbe, String> f = new HashMap<>();
    f.put(Farbe.BLAU, "b");
    System.out.println(f.get(Farbe.BLAU) + Farbe.ROT.compareTo(Farbe.BLAU));
    Comparable<Farbe> cf = Farbe.ROT;
    System.out.println(cf.compareTo(Farbe.ROT));
    ArrayList<Object> l = new ArrayList<>();
    l.add(1);
    l.add('c');
    l.add(2.5);
    l.add(3L);
    l.add(false);
    l.add(null);
    System.out.println(l + " " + l.hashCode() + l.contains(3L) + l.contains(3) + l.indexOf(2.5));
    System.out.println(Double.valueOf(0.1 + 0.2).hashCode() + " " + Character.valueOf('ä').hashCode() + Long.valueOf(-1L).hashCode() + Boolean.FALSE);
  }
}
