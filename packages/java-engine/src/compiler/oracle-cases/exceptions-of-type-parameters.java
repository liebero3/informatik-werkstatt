import java.util.*;

/** `throws T`: which exceptions a call can throw depends on what stands for the type parameter. */
class Late extends Exception { Late(String text) { super(text); } }
class VeryLate extends Late { VeryLate() { super("very late"); } }

class Box<T extends Exception> {
  T problem;
  Box() throws T { }
  Box(T problem) { this.problem = problem; }
  void open() throws T { if (problem != null) throw problem; System.out.println("open"); }
  <S extends T> void refuse(S other) throws S { throw other; }
  <S extends T> void replace(S other) throws T { problem = other; open(); }
  static <X extends Exception> void openAll(ArrayList<Box<X>> boxes) throws X { for (Box<X> box : boxes) box.open(); }
}
class LateBox extends Box<Late> {
  LateBox() throws Late { }
  void open() throws Late { super.open(); throw new Late("late box"); }
}
class QuietBox extends Box<RuntimeException> { }
class SameBox<S extends Exception> extends Box<S> {
  SameBox(S problem) { super(problem); }
  void open() throws S { System.out.println("same"); super.open(); }
  void twice() throws S { open(); this.open(); }
}
class WideBox<S extends Exception> extends Box<S> {
  WideBox() throws S { }
  // Java compares with what `S` is at run time.
  void open() throws Exception { throw new Exception("wide"); }
}
class Both<T extends Exception, U extends T> {
  void first(T t, U u) throws T { if (t == null) throw u; throw t; }
  void second(U u) throws U { throw u; }
}

interface Source<T, X extends Exception> { T read() throws X; }
class Risky implements Source<String, Late> { public String read() throws Late { throw new Late("no text"); } }
class Safe implements Source<String, RuntimeException> { public String read() { return "text"; } }
interface Loud<E1 extends Exception> { void run() throws E1; }
interface Shy<E2 extends Exception> { void run() throws E2; }
abstract class Mixed implements Loud<Late>, Shy<RuntimeException> { void go() { run(); } }
class Mix extends Mixed { public void run() { System.out.println("mix"); } }
interface One { <A extends Exception> void pass(A a) throws A; }
interface Two { <B extends Exception> void pass(B b) throws B; }
class Passing implements One, Two { public <C extends Exception> void pass(C c) throws C { throw c; } }
enum Mode { ON; <T extends Exception> void check(T t) throws T { if (t != null) throw t; } }
record Note<T extends Exception>(T problem) { void show() throws T { throw problem; } }

public class Main {
  static <T extends Exception> void fail(T t) throws T { throw t; }
  static <T extends Exception> T make() throws T { return null; }
  static <T extends Throwable> void sneak(Throwable t) throws T { throw (T) t; }
  static <T, X extends Exception> T read(Source<T, X> source) throws X { return source.read(); }
  static <T extends Exception> void inside(T t) {
    try { throw t; } catch (RuntimeException e) { System.out.println("unchecked"); } catch (Exception e) { System.out.println("checked"); }
  }
  static <T extends Late> void again(T t) throws T { try { throw t; } catch (Late e) { throw e; } }

  public static void main(String[] args) {
    Box<Late> box = new Box<>(new Late("late"));
    try { box.open(); } catch (Late e) { System.out.println(e.getMessage()); }
    try { box.refuse(new VeryLate()); } catch (VeryLate e) { System.out.println("refused"); }
    try { box.replace(new VeryLate()); } catch (Late e) { System.out.println(e.getMessage()); }
    try { new Box<>(new Late("chained")).open(); } catch (Late e) { System.out.println(e.getMessage()); }
    try { Box<Late> empty = new Box<>(); empty.open(); } catch (Late e) { }
    Box<RuntimeException> quiet = new QuietBox();
    quiet.open();
    Box<? extends Late> some = box;
    try { some.open(); } catch (Late e) { System.out.println("some"); }
    try { Box<Late> late = new LateBox(); late.open(); } catch (Late e) { System.out.println(e.getMessage()); }
    try { new SameBox<>(new Late("s")).twice(); } catch (Late e) { System.out.println(e.getMessage()); }
    try { new WideBox<RuntimeException>().open(); } catch (Exception e) { System.out.println(e.getMessage()); }
    try { new Both<Exception, Late>().second(new Late("both")); } catch (Late e) { System.out.println(e.getMessage()); }

    try { fail(new Late("fail")); } catch (Late e) { System.out.println(e.getMessage()); }
    try { Main.<Late>make(); Late none = make(); System.out.println(none); } catch (Late e) { }
    make();
    RuntimeException nothing = make();
    System.out.println(nothing);
    try { sneak(new Late("sneaked")); } catch (Exception e) { System.out.println(e.getMessage()); }
    System.out.println(read(new Safe()).length());
    try { System.out.println(read(new Risky())); } catch (Late e) { System.out.println(e.getMessage()); }
    ArrayList<Box<Late>> boxes = new ArrayList<>();
    boxes.add(box);
    try { Box.openAll(boxes); } catch (Late e) { System.out.println("all"); }
    new Mix().go();
    try { new Passing().pass(new Late("passed")); } catch (Late e) { System.out.println(e.getMessage()); }
    Mode.ON.check(null);
    try { new Note<>(new Late("note")).show(); } catch (Late e) { System.out.println(e.getMessage()); }
    inside(new Late("x"));
    inside(new IllegalStateException());
    try { again(new VeryLate()); } catch (VeryLate e) { System.out.println("again"); } catch (Late e) { System.out.println("other"); }

    Box<? super VeryLate> upper = box;
    Exception known = upper.problem;
    System.out.println(known.getMessage());
  }
}
