/** Values with several types in common: the place decides which one the result has. */
public class Main {
  interface Named { default String name() { return "named"; } }
  interface Sized { default int size() { return 3; } }
  static class Shape { }
  static class Circle extends Shape implements Named, Sized { }
  static class Square extends Shape implements Named, Sized { public String name() { return "square"; } }

  static <T> T last(T a, T b) { return b; }
  static <T extends Shape> T lastShape(T a, T b) { return b; }
  static <T> T same(T x) { return x; }
  static <T extends Byte> T small() { return (T) (Byte) (byte) 1; }
  static String kind(double x) { return "double "; }
  static String kind(Object... x) { return "several "; }
  static void show(Named x) { System.out.println(x.name()); }
  static Sized sized() { return last(new Circle(), new Square()); }

  public static void main(String[] args) {
    Comparable<?> number = last(1, 2.5);
    Comparable<?> mixed = last(1, "a");
    Number same = last(1, 2.5);
    System.out.println(number + " " + mixed + " " + same);
    Named named = last(new Circle(), new Square());
    Shape shape = last(new Circle(), new Square());
    show(last(new Circle(), new Square()));
    show(lastShape(new Circle(), new Square()));
    System.out.println(named.name() + sized().size() + (shape instanceof Named));
    boolean yes = args.length == 0;
    Named chosen = yes ? last(new Circle(), new Square()) : new Circle();
    System.out.println(chosen.name());
    // Java does not turn the result of the outer call into a number, so only the second method is left.
    System.out.println(kind(small()) + kind(same(small())) + kind(same((byte) 1)));
  }
}
