import java.util.*;

class Base<T> {
  void one(T a, ArrayList<T> list) { System.out.println("Base.one"); }
  <S extends T> void two(S a) { System.out.println("Base.two"); }
  <S> S three(S a) { System.out.println("Base.three"); return a; }
  void four(ArrayList<T> list) { System.out.println("Base.four"); }
  ArrayList<T> five() { return null; }
  static <S> S six(S a) { return a; }
  ArrayList<String> names = new ArrayList<>();
}
class Texts extends Base<String> {
  /** Another method: only the first parameter is the same. */
  void one(String a, ArrayList<Integer> list) { System.out.println("Texts.one"); }
  <R extends String> void two(R a) { System.out.println("Texts.two " + a.length()); }
  String three(Object a) { System.out.println("Texts.three"); return "text"; }
  void four(ArrayList list) { System.out.println("Texts.four"); }
  ArrayList<String> five() { return new ArrayList<>(); }
}
class Numbers extends Base<Number> {
  <S extends Number> void two(S a) { System.out.println("Numbers.two " + a.intValue()); }
  <X> X three(X a) { System.out.println("Numbers.three"); return a; }
}
/** Without type arguments, all types in angle brackets of `Base` are gone. */
class Raw extends Base {
  void four(ArrayList list) { System.out.println("Raw.four"); }
  ArrayList<Integer> five() { return new ArrayList<>(); }
  void use() {
    String text = six("six");
    Object any = three("three");
    names.add(5);
    for (Object name : names) System.out.println(text + any + name);
  }
}

public class Main {
  public static void main(String[] args) {
    Base<String> texts = new Texts();
    texts.one("a", new ArrayList<String>());
    new Texts().one("a", new ArrayList<Integer>());
    new Texts().one("a", new ArrayList<String>());
    texts.two("abc");
    try {
      Integer number = texts.three(3);
      System.out.println(number);
    } catch (ClassCastException e) {
      System.out.println("ClassCastException");
    }
    texts.four(new ArrayList<>());
    System.out.println(texts.five().size());
    Base<Number> numbers = new Numbers();
    numbers.two(2.5);
    System.out.println(numbers.three("x"));
    Base raw = new Raw();
    raw.four(new ArrayList<Integer>());
    System.out.println(raw.five());
    new Raw().use();
    Collection<String> collection = new ArrayList<>();
    System.out.println(collection instanceof ArrayList<String> list && list.isEmpty());
  }
}
