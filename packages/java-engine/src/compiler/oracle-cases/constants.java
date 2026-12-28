/** Values Java knows while it compiles: they fit into smaller types, and equal texts are one object. */
public class Main {
  static final int A = 5;
  static final int B = Later.C * 2;
  final int own = 7;
  static byte sum() { return A + B; }
  byte ownByte() { return own; }

  public static void main(String[] args) {
    byte fromLater = Later.C;
    byte inherited = Child.D;
    byte viaInterface = Impl.F;
    byte ofChar = Later.G;
    System.out.println(fromLater + " " + inherited + " " + viaInterface + " " + ofChar + " " + sum() + new Main().ownByte());

    final boolean YES = 3 > 2 && !false;
    byte chosen = YES ? 7 : 300;
    char letter = false ? 65 : 66;
    Byte boxed = true ? 1 : 2;
    Character boxedLetter = false ? 1 : 66;
    byte[] values = { true ? 1 : 2, (int) 5L, (int) 65.9, 5L > 3L ? 1 : 2 };
    System.out.println(chosen + " " + letter + boxed + boxedLetter + values[1] + values[2] + values[3]);

    final double HALF = 2.5;
    final long BIG = 1L << 33;
    final String TEXT = "a";
    byte twice = (int) (HALF * 2);
    byte shifted = (int) (BIG >> 32);
    byte byText = TEXT == "a" ? 1 : 200;
    byte byJoined = "a1" == TEXT + 1 ? 3 : 200;
    System.out.println(twice + " " + shifted + byText + byJoined);

    String part = "b";
    System.out.println(("ab" == "a" + "b") + " " + ("ab" == TEXT + "b") + " " + ("ab" == TEXT + part) + " " + ("a" == (true ? "a" : "b")));
    switch ((byte) 6) {
      case Later.C + 1: System.out.println("seven"); break;
      case Later.C: System.out.println("six");
    }
    System.out.println(Double.MIN_VALUE + " " + Math.PI + Boolean.TRUE);
  }
}
class Later { static final int E = 5, C = E + 1; static final int G = 'a'; }
class Parent { static final int P = 3; }
class Child extends Parent { static final int D = P * 2; }
interface Values { int V = 4; }
class Impl implements Values { static final int F = V + 1; }
