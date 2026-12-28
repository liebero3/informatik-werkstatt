/** The labels of a `switch` over a small number or a character as an object. */
public class Main {
  static final byte B = 5;
  static final short S = 6;
  static final int I = 7;

  static String of(Byte x) { return switch (x) { case 'A' -> "A"; case S -> "S"; case I -> "I"; case (byte) 1 -> "1"; default -> "?"; }; }
  static String of(Short x) { return switch (x) { case 'A' -> "A"; case B -> "B"; case 300 -> "300"; case Byte.MAX_VALUE -> "max"; default -> "?"; }; }
  static String of(Character x) { return switch (x) { case 65 -> "A"; case B -> "B"; case (short) 66 -> "66"; case 'c' -> "c"; default -> "?"; }; }
  static String of(Integer x) { return switch (x) { case 65 -> "A"; case I -> "I"; case -1 -> "-1"; default -> "?"; }; }
  static <T extends Integer> String any(T x) { switch (x) { default: return "any " + x; } }

  public static void main(String[] args) {
    for (int i : new int[] {65, 5, 6, 7, 1, 66, 99, 127, 300, -1}) {
      System.out.println(of((byte) i) + of((short) i) + of((char) i) + of(i));
    }
    System.out.println(any(4));
  }
}
