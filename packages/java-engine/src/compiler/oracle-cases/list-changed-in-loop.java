import java.util.*;

public class Main {
  static void weg(ArrayList<Integer> l) {
    for (Integer i : l) { if (i == 1) l.remove(i); }
  }
  public static void main(String[] args) {
    ArrayList<Integer> l = new ArrayList<>();
    l.add(1);
    l.add(2);
    l.add(3);
    weg(l);
  }
}
