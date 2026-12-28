public class Main {
  static void a(Object o) { System.out.println("O" + o); }
  static void a(long l) { System.out.println("l" + l); }
  static void a(Integer l) { System.out.println("I" + l); }
  static void b(double d) { System.out.println("d" + d); }
  static void b(Object d) { System.out.println("O" + d); }
  static void c(long a, int b) { System.out.println("li"); }
  static void c(int a, long b) { System.out.println("il"); }
  static void c(Object a, Object b) { System.out.println("OO"); }
  static void v(int... x) { System.out.println("v" + x.length); }
  static void v(int a, int b) { System.out.println("ii"); }
  static void v(Object o) { System.out.println("O"); }
  static void w(String s, Object... o) { System.out.println(s + (o == null ? "null" : o.length + "")); }
  static long lang() { return 5; }
  static Long lang2() { return 5L; }
  static double dd(Integer i) { return i; }
  static Double ddd(int i) { return (double) i; }
  static char cc(Character c) { return c; }
  public static void main(String[] args) {
    a(5);
    a('c');
    a(5L);
    a(Integer.valueOf(3));
    a(2.0);
    a("x");
    byte1();
    b(5);
    b(5L);
    b(Integer.valueOf(5));
    b('x');
    c(1.0, 2);
    v();
    v(1);
    v(1, 2);
    v(1, 2, 3);
    w("a");
    w("b", 1);
    w("c", 1, "x");
    w("d", (Object[]) null);
    w("e", new Object[]{1, 2, 3});
    w("f", new int[]{1, 2});
    w("g", (Object) null);
    System.out.println(dd(3) + ddd(4) + cc('x') + lang() + lang2());
    Integer i = 5;
    i++;
    ++i;
    i += 3;
    i = i * 2;
    i -= 1;
    System.out.println(i + " " + i++ + " " + i-- + " " + -i + " " + ~i + (i > 3) + (i == 19) + (i.equals(19)) + i.compareTo(20));
    Double d = 1.5;
    d++;
    d *= 2;
    d += 1;
    System.out.println(d + " " + d / 2 + d.intValue());
    Long l = 5L;
    l++;
    l += 1;
    l <<= 3;
    System.out.println(l + " " + l % 5 + l.equals(56) + l.equals(56L));
    Character c = 'a';
    c++;
    System.out.println(c + " " + (c + 1) + (char) (c + 1) + Character.toUpperCase(c));
    Boolean b = true;
    b = !b;
    b |= true;
    if (b) System.out.println(b && !b);
    while (b) { b = false; }
    System.out.println(b ? 1 : 2);
    Integer x1 = 127, x2 = 127, y1 = 128, y2 = 128;
    System.out.println((x1 == x2) + " " + (y1 == y2) + y1.equals(y2) + (y1 <= y2 && y1 >= y2));
    Long q1 = -128L, q2 = -128L, r1 = -129L, r2 = -129L;
    System.out.println((q1 == q2) + " " + (r1 == r2));
    Character c1 = 127, c2 = 127, c3 = 'ä', c4 = 'ä';
    System.out.println((c1 == c2) + " " + (c3 == c4));
    Double d1 = 1.0, d2 = 1.0;
    System.out.println((d1 == d2) + " " + d1.equals(d2) + (d1 == 1.0));
    Boolean b1 = true, b2 = true;
    System.out.println(b1 == b2);
    Object o1 = 5, o2 = 5;
    System.out.println(o1 == o2);
    Double nan = Double.NaN;
    System.out.println(nan.equals(nan) + " " + (nan == nan) + (nan.doubleValue() == nan));
    Double pz = 0.0, nz = -0.0;
    System.out.println(pz.equals(nz) + " " + (0.0 == nz));
    int[] f = {1, 2, 3};
    Integer ix = 1;
    f[ix]++;
    System.out.println(f[ix] + f[Integer.valueOf(0)]);
    Integer[] g = new Integer[2];
    System.out.println(g[0]);
    g[0] = 4;
    g[0]++;
    g[0] += 5;
    System.out.println(g[0]);
    try { g[1]++; } catch (NullPointerException e) { System.out.println("null in g[1]"); }
    switch (ix) {
      case 1: System.out.println("eins");
      break;
      default: System.out.println("?");
    }
    char cw = 'b';
    Character cb = cw;
    switch (cb) {
      case 'b' -> System.out.println("be");
      default -> System.out.println("?");
    }
  }
  static void byte1() {
    long z = Integer.valueOf(5);
    double y = 'c';
    Object o = 'c';
    Number n = 5;
    System.out.println(z + y + " " + o + n + (o instanceof Character) + (n instanceof Integer) + (int) (Integer) n + n.doubleValue());
  }
}
