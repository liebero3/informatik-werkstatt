import java.util.ArrayList;
import java.util.HashMap;

/** A value chosen by `c ? a : b` or `switch` still knows what is in the list, also without a place that tells. */
public class Main {
  enum Level {
    LOW, HIGH;
    static final String TEXT = "hello";
    static final int NUMBER = 1;
  }

  static <T> ArrayList<T> chosen(ArrayList<T> list, boolean isEmpty) {
    var result = isEmpty ? null : list;
    T first = result.get(0);
    result.add(first);
    return result;
  }

  static int byText(String text) {
    return switch (text) { case Level.TEXT -> 1; case "TEXT", "LOW" -> 2; default -> 3; };
  }

  public static void main(String[] args) {
    boolean yes = args.length == 0;
    int k = 1;
    ArrayList<String> list = new ArrayList<>();
    list.add("hi");
    var x = yes ? list : null;
    String s = x.get(0);
    var y = switch (k) { case 1 -> list; default -> null; };
    String t = y.get(0);
    HashMap<String, ArrayList<Integer>> map = new HashMap<>();
    map.put("a", new ArrayList<>());
    (yes ? map : null).get("a").add(7);
    int seven = (yes ? map : null).get("a").get(0);
    for (var entry : (yes ? map : null).entrySet()) seven += entry.getValue().get(0);
    String[][] rows = {{"r"}};
    var row = yes ? rows[0] : null;
    int length = row[0].length() + chosen(list, false).size();
    System.out.println(s + t + map + seven + length + (yes ? list : null).get(1).length());
    System.out.println(byText("hello") + " " + byText("TEXT") + " " + byText("LOW"));
  }
}
