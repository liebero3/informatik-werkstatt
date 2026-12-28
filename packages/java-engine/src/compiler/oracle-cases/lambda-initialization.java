import java.util.function.*;

/** When classes and interfaces get their start values if lambda expressions are involved. */
public class Main {
  interface WithDefault {
    int X = Main.log("WithDefault");

    void run();

    default void other() { }
  }

  interface Plain {
    int X = Main.log("Plain");

    void run();
  }

  interface Child extends WithDefault {
    int Y = Main.log("Child");
  }

  static int count = 0;

  static int log(String text) {
    System.out.println(text);
    return count++;
  }

  static int zero() {
    return 0;
  }

  public static void main(String[] args) {
    System.out.println("1");
    WithDefault a = () -> { };
    System.out.println("2");
    a.run();
    Plain b = () -> { };
    b.run();
    System.out.println("3 " + Plain.X);
    Child c = () -> { };
    c.run();
    System.out.println("4 " + Child.Y);
    Runnable called = Called::act;
    System.out.println("5");
    called.run();
    Supplier<Created> created = Created::new;
    System.out.println("6");
    created.get();
    Consumer<Received> received = Received::act;
    System.out.println("7");
    received.accept(new Received());
    IntSupplier read = () -> Read.value;
    System.out.println("8");
    System.out.println(read.getAsInt());
    Runnable broken = Broken::act;
    try {
      broken.run();
    } catch (ExceptionInInitializerError e) {
      System.out.println("ExceptionInInitializerError " + e.getCause());
    }
    try {
      broken.run();
    } catch (NoClassDefFoundError e) {
      System.out.println("NoClassDefFoundError");
    }
  }
}

class Called {
  static int s = Main.log("Called");

  static void act() {
    Main.log("act");
  }
}

class Created {
  static int s = Main.log("Created");

  Created() {
    Main.log("new Created");
  }
}

class Received {
  static int s = Main.log("Received");

  void act() {
    Main.log("act");
  }
}

class Read {
  static int s = Main.log("Read");
  static int value = 7;
}

class Broken {
  static int s = 1 / Main.zero();

  static void act() { }
}
