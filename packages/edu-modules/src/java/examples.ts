import type { CompilationUnitMode } from "@oide/java-engine/contracts";

export type JavaStarterExampleId =
  | "nrw-bst"
  | "turtle-koch"
  | "jep512-ef"
  | "junit5-suite"
  | "pointer-camera-demo";

export interface JavaStarterExample {
  readonly id: JavaStarterExampleId;
  readonly labelDe: string;
  readonly compilationMode: CompilationUnitMode;
  readonly defaultAction: "run" | "test";
  readonly source: string;
}

export const JAVA_STARTER_EXAMPLES: readonly JavaStarterExample[] = [
  {
    id: "nrw-bst",
    labelDe: "NRW BinarySearchTree & List",
    compilationMode: "standard",
    defaultAction: "run",
    source: `// NRW-Abitur-Datenstrukturen: BinarySearchTree<Patient> & List<String>
class Patient implements ComparableContent<Patient> {
  int id;
  String name;

  Patient(int id, String name) {
    this.id = id;
    this.name = name;
  }

  public boolean isGreater(Patient other) { return this.id > other.id; }
  public boolean isEqual(Patient other) { return this.id == other.id; }
  public boolean isLess(Patient other) { return this.id < other.id; }
}

public class Main {
  static void inorder(BinarySearchTree<Patient> tree, List<String> out) {
    if (tree == null || tree.isEmpty()) return;
    inorder(tree.getLeftTree(), out);
    Patient p = tree.getContent();
    out.append(p.id + ": " + p.name);
    inorder(tree.getRightTree(), out);
  }

  public static void main(String[] args) {
    BinarySearchTree<Patient> praxis = new BinarySearchTree<>();
    praxis.insert(new Patient(50, "Anna"));
    praxis.insert(new Patient(20, "Ben"));
    praxis.insert(new Patient(80, "Clara"));
    praxis.insert(new Patient(35, "David"));

    List<String> sortiert = new List<>();
    inorder(praxis, sortiert);
    sortiert.toFirst();
    while (sortiert.hasAccess()) {
      System.out.println(sortiert.getContent());
      sortiert.next();
    }

    Patient gesucht = praxis.search(new Patient(35, ""));
    System.out.println("Gefunden: " + gesucht.name);
  }
}
`,
  },
  {
    id: "turtle-koch",
    labelDe: "Java Turtle Koch-Schneeflocke",
    compilationMode: "standard",
    defaultAction: "run",
    source: `// Rekursive Koch-Schneeflocke direkt auf der @oide/stage-Bühne
public class Main {
  static void koch(Turtle t, int tiefe, double laenge) {
    if (tiefe == 0) {
      t.forward(laenge);
      return;
    }
    double drittel = laenge / 3.0;
    koch(t, tiefe - 1, drittel);
    t.left(60.0);
    koch(t, tiefe - 1, drittel);
    t.right(120.0);
    koch(t, tiefe - 1, drittel);
    t.left(60.0);
    koch(t, tiefe - 1, drittel);
  }

  public static void main(String[] args) {
    Turtle t = new Turtle();
    t.penUp();
    t.jumpTo(-110.0, 65.0);
    t.turnTo(0.0);
    t.penDown();
    t.setColor("#0072B2");
    t.setWidth(2.0);
    for (int seite = 0; seite < 3; seite++) {
      koch(t, 2, 220.0);
      t.right(120.0);
    }
    System.out.println("Koch-Schneeflocke gezeichnet!");
  }
}
`,
  },
  {
    id: "jep512-ef",
    labelDe: "JEP-512 ef-starter (Compact Source)",
    compilationMode: "compact_source",
    defaultAction: "run",
    source: `// Einstieg ohne Klassen-Boilerplate (JEP 512 / EF-Starter)
void main() {
  IO.println("Hallo EF-Informatik!");
  int summe = 0;
  for (int i = 1; i <= 10; i++) {
    summe += i;
  }
  IO.println("Summe 1..10 = " + summe);
}
`,
  },
  {
    id: "junit5-suite",
    labelDe: "JUnit 5 Test-Suite",
    compilationMode: "standard",
    defaultAction: "test",
    source: `import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.*;

public class StackTest {
  Stack<String> stack;

  @BeforeEach
  void setUp() {
    stack = new Stack<>();
  }

  @Test
  void neuerStackIstLeer() {
    assertTrue(stack.isEmpty());
    assertNull(stack.top());
  }

  @Test
  void lifoReihenfolge() {
    stack.push("eins");
    stack.push("zwei");
    assertEquals("zwei", stack.top());
    stack.pop();
    assertEquals("eins", stack.top());
  }
}
`,
  },
  {
    id: "pointer-camera-demo",
    labelDe: "Zeiger-Unfall Demo (NRW Queue & List)",
    compilationMode: "standard",
    defaultAction: "run",
    source: `// Zeiger-Unfall-Kamera Demo: NRW Queue, Aliasing & List mit current-Zeiger
public class Main {
  public static void main(String[] args) {
    Queue<String> warte = new Queue<>();
    Queue<String> alias = warte; // Aliasing: beide Variablen zeigen auf dieselbe Queue!

    warte.enqueue("Jan");
    warte.enqueue("Kim");
    alias.enqueue("Lea");

    List<String> namen = new List<>();
    namen.append("A");
    namen.append("B");
    namen.append("C");
    namen.toFirst();
    namen.next(); // current steht auf "B"

    System.out.println("Vorn in Queue: " + warte.front());
    System.out.println("Aktuell in List: " + namen.getContent());

    warte.dequeue(); // "Jan" wird abgehaengt -> Zeiger-Kamera & Time-Travel!
    System.out.println("Nach dequeue(): " + alias.front());
  }
}
`,
  },
];
