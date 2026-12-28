import java.util.ArrayList;

/** Constants of one small type may go into the class of another; `null instanceof` works with every type. */
public class Main {
  static final byte B = 5;
  static <T> boolean isNull() { return null instanceof T; }

  static String kind(Object x) {
    return x instanceof Byte ? "Byte" : x instanceof Short ? "Short" : x instanceof Character ? "Character" : "?";
  }

  public static void main(String[] args) {
    final byte b = 5;
    final char c = 'c';
    Short first = (byte) 5, second = b, third = B, fourth = c;
    Character sign = (byte) 65, other = (short) 66, small = b;
    Byte tiny = (short) 7, letter = c;
    System.out.println(kind(first) + first + second + third + fourth + " " + kind(sign) + sign + other + (int) small + " " + kind(tiny) + tiny + letter);
    System.out.println(isNull() + " " + (null instanceof ArrayList<String>) + (null instanceof String[]));
  }
}
