import java.util.ArrayList;
import java.util.HashMap;

class Entry { int a = 4; }
class Iterator { int n = 3; }
class MapEntry { }
interface Set { }
public class Main {
  public static void main(String[] args) {
    ArrayList<Entry> l = new ArrayList<>();
    l.add(new Entry());
    for (Entry e : l) System.out.println(e.a);
    HashMap<String, Entry> m = new HashMap<>();
    m.put("x", new Entry());
    for (String s : m.keySet()) System.out.println(s + m.get(s).a + new Iterator().n);
    for (Entry e : m.values()) System.out.println(e.a);
    for (java.util.Map.Entry<String, Entry> e : m.entrySet()) System.out.println(e.getKey() + e.getValue().a);
    for (var e : m.entrySet()) System.out.println(e.getKey() + e.getValue().a);
  }
}
