/** `Math.round` turns whole numbers into a `float` first and gives an `int`. */
public class Main {
  static String kind(int x) { return x + " "; }
  static String kind(long x) { return x + "L "; }
  static <T extends Integer> T one() { return (T) (Integer) 16777217; }
  static <T extends Double> T real() { return (T) (Double) 2.5; }
  static <T> T same(T x) { return x; }

  public static void main(String[] args) {
    byte b = 5;
    short s = 300;
    boolean yes = true;
    System.out.println(kind(Math.round(b)) + kind(Math.round(s)) + kind(Math.round('a')) + kind(Math.round(7)) + kind(Math.round(7L)));
    long[] numbers = {
      16777216, 16777217, 16777218, 16777219, -16777217, 33554434, 33554435, 33554437, 123456789, -123456789, 2147483520,
      2147483583, 2147483584, 2147483647, 2147483648L, -2147483648, -2147483649L, 4294967296L, 9007199791611905L,
      Long.MAX_VALUE, Long.MIN_VALUE, 0, -1,
    };
    for (long number : numbers) System.out.print(kind(Math.round(number)) + ((int) number == number ? kind(Math.round((int) number)) : ""));
    System.out.println();
    double[] reals = {
      2.5, -2.5, 0.49999999999999994, 0.5, -0.5, -0.5000000000000001, -1e-20, 16777217, 4503599627370495.5, -4503599627370495.5,
      4503599627370497.0, 1e300, -1e300, Double.NaN, -0.0, 2147483647.5,
    };
    for (double real : reals) System.out.print(kind(Math.round(real)));
    System.out.println();
    System.out.println(kind(Math.round(Integer.valueOf(16777219))) + kind(Math.round(Long.valueOf(33554435))) + kind(Math.round(Double.valueOf(1.5))));
    System.out.println(kind(Math.round(one())) + kind(Math.round(real())) + kind(Math.round(same(4))) + kind(Math.round(same(4.5))));
    System.out.println(kind(Math.round(yes ? 1 : 2)) + kind(Math.round(yes ? 1 : 2.5)) + kind(Math.round(yes ? 1 : 2L)));
    int i = Math.round(9 / 2) + 1;
    double half = Math.round(5) / 2;
    Object object = Math.round(4);
    System.out.println(i + " " + half + " " + (object instanceof Integer));
  }
}
