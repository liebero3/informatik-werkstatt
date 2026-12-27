public class Main {
  Integer feld;
  static Double sf;
  static Integer m() { return null; }
  static int r(Integer x) { return x; }
  static void nimm(double d) { }
  public static void main(String[] args) {
    Integer n = null;
    Main m = new Main();
    Integer[] a = new Integer[1];
    Boolean b = null;
    Character c = null;
    Double d = null;
    Long l = null;
    try { int x = n; } catch (NullPointerException e) { System.out.println(e.getMessage()); }
    try { System.out.println(m.feld + 1); } catch (NullPointerException e) {
      System.out.println(e.getMessage());
    }
    try { sf += 1; } catch (NullPointerException e) { System.out.println(e.getMessage()); }
    try { nimm(d); } catch (NullPointerException e) { System.out.println(e.getMessage()); }
    try { r(null); } catch (NullPointerException e) { System.out.println(e.getMessage()); }
    try { long x = m(); } catch (NullPointerException e) { System.out.println(e.getMessage()); }
    try { int x = a[0]; } catch (NullPointerException e) { System.out.println(e.getMessage()); }
    try {
      if (b) { }
    } catch (NullPointerException e) { System.out.println(e.getMessage()); }
    try { char x = c; } catch (NullPointerException e) { System.out.println(e.getMessage()); }
    try {
      if (l == 5) { }
    } catch (NullPointerException e) { System.out.println(e.getMessage()); }
    try { n++; } catch (NullPointerException e) { System.out.println(e.getMessage()); }
    try {
      switch (n) { case 1: }
    } catch (NullPointerException e) { System.out.println(e.getMessage()); }
    try { n.equals(3); } catch (NullPointerException e) { System.out.println(e.getMessage()); }
    try { l.compareTo(3L); } catch (NullPointerException e) { System.out.println(e.getMessage()); }
    try { d.intValue(); } catch (NullPointerException e) { System.out.println(e.getMessage()); }
    try { System.out.println(b ? 1 : 2); } catch (NullPointerException e) {
      System.out.println(e.getMessage());
    }
    System.out.println(n + " " + d + (n == null));
    try { boolean x = !b; } catch (NullPointerException e) { System.out.println(e.getMessage()); }
    try { d = -d; } catch (NullPointerException e) { System.out.println(e.getMessage()); }
  }
}
