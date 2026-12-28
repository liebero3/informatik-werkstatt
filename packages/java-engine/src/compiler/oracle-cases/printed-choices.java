/** `println`, `valueOf` and `printf` with values that only find their type at the place they go to. */
public class Main {
  static <T> T id(T x) { return x; }
  static <T> T any() { return null; }
  static <T extends Number> T number() { return null; }

  public static void main(String[] args) {
    Integer whole = 7;
    Double half = 2.5;
    Character sign = 'z';
    Byte small = 3;
    for (int n = 1; n < 3; n++) {
      System.out.println(switch (n) { case 1 -> whole; default -> half; });
      System.out.println(switch (n) { case 1 -> sign; default -> whole; });
      System.out.println(switch (n) { case 1 -> 'a'; default -> 65; });
      System.out.println(switch (n) { case 1 -> 'a'; default -> 2.5; });
      System.out.println(switch (n) { case 1 -> id(1); default -> small; });
      System.out.println(switch (n) { case 1 -> "s"; default -> 5; });
      System.out.println(n == 1 ? id(1) : id('c'));
      System.out.println(String.valueOf(switch (n) { case 1 -> 5L; default -> 2.5; }));
      System.out.println(String.valueOf(n == 1 ? id('c') : half));
      System.out.printf("%s %s%n", switch (n) { case 1 -> 'a'; default -> 65; }, n == 1 ? id(1) : 2.5);
      StringBuilder text = new StringBuilder();
      System.out.println(text.append(switch (n) { case 1 -> whole; default -> sign; }));
    }
    System.out.println(number());
  }
}
