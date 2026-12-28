interface F { int n(); }
class A implements F {
  public int n() { return 1; }
}
class B implements F {
  public int n() { return 2; }
}
class Fehler1 extends RuntimeException { }
class Fehler2 extends RuntimeException { }
public class Main {
  static F f(boolean b) { return b ? new A() : new B(); }
  static int g(F f) { return f.n(); }
  static void p(Object o) { System.out.println("O" + o); }
  static void p(int o) { System.out.println("i" + o); }
  static void p(double o) { System.out.println("d" + o); }
  static void p(char o) { System.out.println("c" + o); }
  public static void main(String[] args) {
    boolean b = args.length == 0;
    F f = b ? new A() : new B();
    System.out.println(f.n() + g(b ? new B() : new A()) + (b ? new A() : new B()).n() + f(!b).n());
    int i = 98;
    System.out.println(b ? 1 : 'a');
    System.out.println(b ? i : 'a');
    System.out.println(b ? 98 : 'a');
    System.out.println(b ? 1 : 2.0);
    System.out.println(b ? "a" : 5);
    Object o = b ? 1 : "s";
    System.out.println(o);
    p(b ? 1 : 2.0);
    p(b ? 'a' : 0);
    p(b ? 'a' : i);
    p(b ? 1 : "x");
    p(b ? null : 0);
    Integer n = null;
    try { int x = b ? n : 5; } catch (NullPointerException e) { System.out.println(e.getMessage()); }
    try { Integer x = b ? n : 5; } catch (NullPointerException e) { System.out.println(e.getMessage()); }
    Integer x = b ? n : Integer.valueOf(5);
    System.out.println(x);
    System.out.println((b ? 'x' : 'y') + 1);
    long l = b ? 1 : 2L;
    System.out.println(b ? null : null + "x");
    try { throw b ? new Fehler1() : new Fehler2(); } catch (RuntimeException e) { System.out.println(e); }
    var v = b ? new A() : new B();
    System.out.println(v.n());
    Character c = 'q';
    System.out.println(b ? c : 1);
    System.out.println(b ? c : i);
    System.out.println(false ? 1 : 'b');
  }
}
