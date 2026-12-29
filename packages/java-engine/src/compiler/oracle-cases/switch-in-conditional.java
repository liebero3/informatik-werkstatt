/** `c ? a : b` calculates with numbers before it hands them on, also if they come from a `switch`. */
public class Main {
  static String kind(Object x) { return "Object " + x + " "; }
  static String kind(long x) { return "long " + x + " "; }
  static <T> T same(T x) { return x; }

  public static void main(String[] args) {
    boolean yes = args.length == 0;
    int x = 1;
    Character sign = 'C';
    Object value = yes ? switch (x) { case 1 -> sign; default -> 2L; } : switch (x) { case 1 -> 1; default -> 2L; };
    System.out.print(value + " ");
    value = yes ? switch (x) { case 1 -> 'a'; default -> 2L; } : 5L;
    System.out.print(value + " ");
    value = yes ? switch (x) { case 1 -> same('a'); default -> 2L; } : 1L;
    System.out.print(value + " ");
    value = yes ? switch (x) { case 1 -> 'a'; default -> 2L; } : "s";
    System.out.println(value);
    System.out.print(yes ? switch (x) { case 1 -> 'a'; default -> 65; } : 'c');
    System.out.print(yes ? switch (x) { case 1 -> 'a'; default -> 2L; } : 1L);
    System.out.println(kind(yes ? switch (x) { case 1 -> 'a'; default -> 2L; } : 1L));
    Double real = yes ? switch (x) { case 1 -> 7; default -> 8.0; } : 2.5;
    Long whole = yes ? switch (x) { case 1 -> 7L; default -> 8L; } : null;
    System.out.println(real + " " + whole);
  }
}
