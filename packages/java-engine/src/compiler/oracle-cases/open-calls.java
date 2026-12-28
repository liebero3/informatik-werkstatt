import java.util.ArrayList;

/** Generic calls that only learn at their place which types they stand for. */
public class Main {
  static <T> T[] make(T... xs) { return xs; }
  static <T> T id(T x) { return x; }
  static <A, B> A first(A a, B b) { return a; }
  static <T> ArrayList<T> listOf(T... xs) { System.out.println(kind(xs)); return new ArrayList<T>(); }
  static <T extends Number> T number() { return null; }
  static <T extends Comparable<T>> T comparable() { return null; }
  static <T extends Shape> T shape() { return null; }
  static <A extends Double, B extends A> B dependent() { return null; }
  static <A extends Byte, B extends A> B dependentByte() { return null; }

  interface Shape { }
  static final class Circle { }
  static class Box<T> {
    Object values;
    Box(T... values) { this.values = values; }
  }
  static class Price<T extends Double> {
    T value;
    Price(T value) { this.value = value; }
    double twice() { double d = this.value; return d + this.value; }
    <S extends T> double same(S other) { return this.own(other); }
    <S extends T> double own(S other) { double d = other; return d; }
  }
  static class Named {
    String kind;
    Named(String s) { kind = "String"; }
    Named(Double d) { kind = "Double"; }
  }

  static String kind(Object x) {
    return (x instanceof Integer[] ? "I" : "-") + (x instanceof Number[] ? "N" : "-") + (x instanceof String[] ? "S" : "-")
      + (x instanceof Comparable[] ? "C" : "-") + (x instanceof Object[] ? "O" : "-");
  }
  static void takeTexts(String[] x) { System.out.println(x.length + kind(x)); }
  static void takeNumbers(Number[] x) { System.out.println(x.length + kind(x)); }
  static Number[] numbers() { return make(1, 2); }

  static void a(String s) { System.out.println("a String"); }
  static void a(Integer s) { System.out.println("a Integer"); }
  static void b(String s) { System.out.println("b String"); }
  static void b(Object s) { System.out.println("b Object"); }
  static void c(Comparable<Integer> s) { System.out.println("c Comparable"); }
  static void c(Object s) { System.out.println("c Object"); }
  static void d(int[] s) { System.out.println("d int[]"); }
  static void d(Object s) { System.out.println("d Object"); }
  static void e(char s) { System.out.println("e char"); }
  static void e(Object s) { System.out.println("e Object"); }
  static void f(int s) { System.out.println("f int"); }
  static void f(String s) { System.out.println("f String"); }
  static <T> void g(T x) { System.out.println("g 1"); }
  static <T, U> void g(T x, U... y) { System.out.println("g 2"); }

  public static void main(String[] args) {
    boolean yes = args.length == 0;
    String[] none = make();
    Number[] two = make(1, 2);
    Object[] objects = make(1, 2);
    Comparable<Integer>[] comparables = make(1, 2);
    Number[] chosen = yes ? make(1) : make(2.5);
    Number[] inParentheses = (make(1));
    Number[] bySwitch = switch (args.length) { case 0 -> make(1); default -> make(2.5); };
    Number[][] nested = { make(1), make(2.5) };
    String[][] deep = make(make("a"), make());
    String[] fromFirst = first(make(), 1);
    var free = make(1, 2.5);
    System.out.println(kind(none) + kind(two) + kind(objects) + kind(comparables) + kind(chosen) + kind(inParentheses));
    System.out.println(kind(bySwitch) + kind(nested[0]) + kind(nested[1]) + kind(deep[1]) + kind(fromFirst) + free.length);
    System.out.println(kind(numbers()) + id(make()).length);
    takeTexts(make());
    takeTexts(make(null, "a"));
    takeTexts(yes ? make() : make("x"));
    takeNumbers(make(1, 2));
    takeNumbers(make());

    ArrayList<Number> numbers = listOf(1, 2);
    ArrayList<Object> all = listOf();
    ArrayList<String> texts = listOf();
    numbers = id(listOf(1, 2));
    ArrayList<Comparable<String>> few = id(id(listOf("a")));
    Box<Number> numberBox = new Box<>(1, 2);
    Box<String> textBox = new Box<>();
    System.out.println(kind(numberBox.values) + kind(textBox.values));

    a(number());
    b(number());
    b(id(number()));
    b((number()));
    b(yes ? number() : number());
    c(number());
    d(comparable());
    e(number());
    try { f(number()); } catch (NullPointerException x) { System.out.println("no int"); }
    System.out.println(new Named(number()).kind);
    Comparable<?> both = number();
    Shape other = number();
    Circle circle = shape();
    String text = comparable();
    Integer whole = comparable();
    System.out.println(both + " " + other + circle + text + whole);

    Double half = dependent();
    Byte small = dependentByte();
    Price<Double> price = new Price<Double>(2.5);
    System.out.println(half + " " + small + price.twice() + price.same(1.5));
    Main.<String, Integer>g("a");
    Main.<String>g("a");
  }
}
