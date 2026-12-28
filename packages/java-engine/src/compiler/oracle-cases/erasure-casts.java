import java.util.*;

public class Main {
  @SuppressWarnings("unchecked") public static void main(String[] args) {
    ArrayList roh = new ArrayList();
    roh.add("x");
    roh.add(5);
    ArrayList<Integer> zahlen = roh;
    System.out.println(zahlen.size());
    for (Object o : zahlen) System.out.println(o);
    try { for (Integer i : zahlen) System.out.println(i); } catch (ClassCastException e) {
      System.out.println(e.getMessage());
    }
    try { int z = zahlen.get(0); } catch (ClassCastException e) { System.out.println(e.getMessage()); }
    Object o = "s";
    try { Integer i = (Integer) o; } catch (ClassCastException e) { System.out.println(e.getMessage()); }
    try { Double d = (Double) (Object) 5; } catch (ClassCastException e) {
      System.out.println(e.getMessage());
    }
    try {
      Comparable c = "a";
      c.compareTo(5);
    } catch (ClassCastException e) { System.out.println(e.getMessage()); }
    try {
      Object it = roh.iterator();
      String s = (String) it;
    } catch (ClassCastException e) { System.out.println(e.getMessage()); }
    for (Object x : roh) System.out.print(x);
  }
}
