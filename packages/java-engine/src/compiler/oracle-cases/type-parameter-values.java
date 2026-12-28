import java.util.ArrayList;

/** What Java allows with a value of a type parameter: casts to simple types, `++`, `+=` with a text. */
public class Main {
  static <T> int whole(T x) { return (int) x; }
  static <T extends Number> double real(T x) { return (double) x; }
  static <T extends Comparable<?>> char sign(T x) { return (char) x; }
  static <T, U extends T> boolean flag(U x) { return (boolean) x; }
  static <T extends Integer> long wide(T x) { return (long) x + (int) x; }
  static <T> long first(T[] x) { return (long) x[0]; }
  static <T> Integer boxed(T x) { return (Integer) x; }

  static class Box<T> {
    T value;
    Box(T value) { this.value = value; }
    int whole() { return (int) value; }
    void grow() { value += "!"; }
  }

  static <T extends Integer> T next(T x) {
    T old = x++;
    ++x;
    x--;
    return ++x > old ? x : old;
  }
  static <T extends Character> T nextSign(T x) { x++; return x; }
  static <T extends Double> void both(T[] x) { x[0]++; System.out.print(x[0]-- + " " + --x[0] + " "); }

  static <T> T text(T x) { x += "a"; return x; }
  static <T extends String> T longer(T x) { x += "b"; x += ("c" + 1); return x; }
  static <T extends Comparable<T>> T sorted(T x) { x += "d"; return x; }
  static <T> void inside(T[] x) { x[0] += "e"; System.out.println(x[0]); }

  static String attempt(int kind) {
    try {
      Object wrong = "text";
      return switch (kind) {
        case 0 -> "" + whole(wrong);
        case 1 -> "" + real(5);
        case 2 -> "" + whole((Object) null);
        case 3 -> "" + flag('c');
        default -> { Integer number = text(5); yield "" + number; }
      };
    } catch (ClassCastException e) {
      return "ClassCastException";
    } catch (NullPointerException e) {
      return "NullPointerException";
    }
  }

  public static void main(String[] args) {
    System.out.println(whole(5) + real(2.5) + sign('x') + " " + flag(true) + wide(4) + first(new Long[] {7L}) + boxed(8));
    Box<Object> box = new Box<>(3);
    System.out.print(box.whole() + (int) box.value);
    box.grow();
    System.out.println(box.value);
    System.out.print(next(5) + " " + nextSign('a') + " ");
    both(new Double[] {2.5});
    System.out.println();
    Object number = text(5);
    System.out.println(number + text("q") + longer("r") + sorted("s"));
    inside(new Object[] {1});
    for (int i = 0; i < 5; i++) System.out.println(attempt(i));
    ArrayList<Integer> list = new ArrayList<>();
    list.add(4);
    for (Integer one : list) System.out.println(whole(one));
  }
}
