import java.util.*;

/**
 * A class inherits a method and a `default` one that differ only in what is in angle brackets. Which of
 * them runs depends on the types a call names, also if the library or a loop makes it.
 */
class Num {
  int n;
  Num(int n) { this.n = n; }
}
class ByObject extends Num {
  ByObject(int n) { super(n); }
  public int compareTo(Object other) { System.out.print("[class]"); return n - ((Num) other).n; }
}
class ByAnything extends Num {
  ByAnything(int n) { super(n); }
  public <T> int compareTo(T other) { System.out.print("[generic]"); return n - ((Num) other).n; }
}
interface Backwards<T extends Num> extends Comparable<T> { }
interface FirstBackwards extends Backwards<First> {
  default int compareTo(First other) { System.out.print("[default]"); return other.n - 1; }
}
interface SecondBackwards extends Backwards<Second> {
  default int compareTo(Second other) { System.out.print("[default]"); return other.n - 1; }
}
class First extends ByObject implements FirstBackwards { First(int n) { super(n); } }
class Second extends ByAnything implements SecondBackwards { Second(int n) { super(n); } }

/** `equals` with a type of its own does not replace the one the library calls. */
class Loose extends Num {
  Loose(int n) { super(n); }
  public boolean equals(Loose other) { return other.n == n; }
}
class Strict extends Num {
  Strict(int n) { super(n); }
  public boolean equals(Object other) { return other instanceof Num && ((Num) other).n == n; }
  public int hashCode() { return n; }
}
class StrictChild extends Strict {
  StrictChild(int n) { super(n); }
  public boolean equals(StrictChild other) { return false; }
}

class Words {
  public Iterator iterator() { return List2.of("class"); }
}
class List2 {
  static Iterator<String> of(String word) { ArrayList<String> list = new ArrayList<>(); list.add(word); return list.iterator(); }
}
interface Defaults extends Iterable<String> {
  default Iterator<String> iterator() { return List2.of("default"); }
}
class Sentence extends Words implements Defaults { }

class Storage {
  public Object put(Object value) { return "Storage"; }
}
class TextStorage extends Storage {
  public String put(Object value) { return "TextStorage"; }
}
interface Keeper { default <A> A put(A value) { return value; } }
class Safe extends TextStorage implements Keeper { }

class Old<T> { public String take(ArrayList<T> list) { return "Old"; } }
class Newer extends Old { public String take(Object list) { return "Newer"; } }
interface Taker { default String take(ArrayList<String> list) { return "Taker"; } }
class Both extends Newer implements Taker { }

public class Main {
  static <T extends Comparable<? super T>> void sort(ArrayList<T> list) {
    for (int i = 1; i < list.size(); i++) {
      for (int j = i; j > 0 && list.get(j - 1).compareTo(list.get(j)) > 0; j--) {
        T value = list.get(j);
        list.set(j, list.get(j - 1));
        list.set(j - 1, value);
      }
    }
  }

  static <T> void find(ArrayList<T> list, T value) {
    System.out.println(list.contains(value) + " " + list.indexOf(value) + " " + list.remove(value) + " " + list.size());
  }

  public static void main(String[] args) {
    ArrayList<First> firsts = new ArrayList<>();
    ArrayList<Second> seconds = new ArrayList<>();
    for (int n : new int[] { 3, 1, 2 }) { firsts.add(new First(n)); seconds.add(new Second(n)); }
    sort(firsts);
    sort(seconds);
    for (First f : firsts) System.out.print(" " + f.n);
    for (Second s : seconds) System.out.print(" " + s.n);
    System.out.println();
    Comparable raw = firsts.get(0);
    Backwards<Second> named = seconds.get(0);
    FirstBackwards own = firsts.get(0);
    System.out.println(raw.compareTo(firsts.get(2)));
    System.out.println(named.compareTo(seconds.get(2)));
    System.out.println(own.compareTo(firsts.get(2)));
    System.out.println(firsts.get(0).compareTo(firsts.get(2)));
    System.out.println(seconds.get(0).compareTo(seconds.get(2)));

    ArrayList<Loose> loose = new ArrayList<>();
    loose.add(new Loose(1));
    find(loose, new Loose(1));
    System.out.println(loose.get(0).equals(new Loose(1)));
    ArrayList<Strict> strict = new ArrayList<>();
    strict.add(new Strict(1));
    strict.add(new StrictChild(2));
    find(strict, new StrictChild(2));
    System.out.println(new StrictChild(2).equals(new StrictChild(2)) + " " + new StrictChild(2).equals(new Strict(2)));

    for (Object word : new Sentence()) System.out.println(word);
    Iterable<String> words = new Sentence();
    for (String word : words) System.out.println(word);

    Safe safe = new Safe();
    Keeper keeper = safe;
    Storage storage = safe;
    Object kept = keeper.put("keeper");
    System.out.println(safe.put("x") + " " + kept + " " + storage.put("x"));

    ArrayList<Integer> numbers = new ArrayList<>();
    Taker taker = new Both();
    System.out.println(new Both().take(numbers) + " " + new Both().take(new ArrayList<String>()) + " " + new Both().take("x") + " " + taker.take(null));
  }
}
