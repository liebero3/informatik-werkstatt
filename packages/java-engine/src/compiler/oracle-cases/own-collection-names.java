import java.util.ArrayList;
import java.util.HashMap;

class Collection { }
class Map { static class Entry { int x = 4; } }
class Set { }
class Long { int x = 3; }
enum Farbe { ROT, BLAU }
public class Main {
  static <T extends Long> int own(T value) { Long same = value; return same.x; }
  public static void main(String[] args) {
    ArrayList<Object> list = new ArrayList<>();
    list.add(list);
    System.out.println(list);
    HashMap<String, Object> map = new HashMap<>();
    map.put("a", map);
    System.out.println(map);
    Map.Entry own = new Map.Entry();
    System.out.println(own.x);
    for (java.util.Map.Entry<String, Object> e : map.entrySet()) System.out.println(e.getKey());
    System.out.println(own(new Long()));
    System.out.println(Farbe.ROT.compareTo(Farbe.BLAU));
  }
}
