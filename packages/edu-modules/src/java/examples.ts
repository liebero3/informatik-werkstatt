import type { CompilationUnitMode } from "@oide/java-engine/contracts";

export type JavaStarterExampleId =
  | "nrw-bst"
  | "nrw-schulbibliothek-db"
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
  /** Optional SQL schema + seed for NRW Q1/Q2 `DatabaseConnector` starter examples. */
  readonly databaseSeedSql?: string;
  /** Optional prefilled ad-hoc SQL query for the „Datenbank & SQL“ tab. */
  readonly defaultTestSql?: string;
}

/**
 * Built-in NRW Q1/Q2 school library database ("Schulbibliothek") with normalized
 * relational tables (`autoren`, `buecher`, `ausleihen`) and foreign keys for
 * live `DatabaseConnector`/`QueryResult` exercises and ER-diagram inspection.
 */
export const NRW_SCHULBIBLIOTHEK_SEED_SQL = `
CREATE TABLE autoren (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  fachgebiet TEXT NOT NULL
);

CREATE TABLE buecher (
  id INTEGER PRIMARY KEY,
  titel TEXT NOT NULL,
  autor_id INTEGER NOT NULL,
  erscheinungsjahr INTEGER NOT NULL,
  verfuegbar INTEGER NOT NULL,
  FOREIGN KEY (autor_id) REFERENCES autoren(id)
);

CREATE TABLE ausleihen (
  id INTEGER PRIMARY KEY,
  buch_id INTEGER NOT NULL,
  schueler TEXT NOT NULL,
  datum TEXT NOT NULL,
  FOREIGN KEY (buch_id) REFERENCES buecher(id)
);

INSERT INTO autoren (id, name, fachgebiet) VALUES
  (1, 'Ada Lovelace', 'Algorithmen'),
  (2, 'Alan Turing', 'Berechenbarkeit'),
  (3, 'Grace Hopper', 'Compilerbau'),
  (4, 'Donald Knuth', 'Datenstrukturen');

INSERT INTO buecher (id, titel, autor_id, erscheinungsjahr, verfuegbar) VALUES
  (1, 'Analytische Algorithmen', 1, 1843, 1),
  (2, 'Grundlagen der Berechenbarkeit', 2, 1936, 1),
  (3, 'Moderne Compiler und Sprachen', 3, 1959, 0),
  (4, 'Kunst der Programmierung', 4, 1968, 1);

INSERT INTO ausleihen (id, buch_id, schueler, datum) VALUES
  (1, 3, 'Anna (Q1)', '2026-09-12'),
  (2, 1, 'Ben (Q2)', '2026-09-15');
`.trim();

export const NRW_SCHULBIBLIOTHEK_DEFAULT_TEST_SQL = `SELECT b.id, b.titel, a.name AS autor, b.erscheinungsjahr
FROM buecher b
JOIN autoren a ON b.autor_id = a.id
ORDER BY b.id;`;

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
    id: "nrw-schulbibliothek-db",
    labelDe: "Java + SQL: Schulbibliothek (DatabaseConnector)",
    compilationMode: "standard",
    defaultAction: "run",
    databaseSeedSql: NRW_SCHULBIBLIOTHEK_SEED_SQL,
    defaultTestSql: NRW_SCHULBIBLIOTHEK_DEFAULT_TEST_SQL,
    source: `// NRW-KLP Q1/Q2: Datenbankzugriff mit DatabaseConnector & QueryResult
public class Main {
  public static void main(String[] args) {
    DatabaseConnector db = new DatabaseConnector("localhost", 0, "schulbibliothek", "", "");

    // 1. SELECT mit JOIN über buecher und autoren
    db.executeStatement(
      "SELECT b.id, b.titel, a.name AS autor, b.erscheinungsjahr " +
      "FROM buecher b " +
      "JOIN autoren a ON b.autor_id = a.id " +
      "ORDER BY b.id"
    );

    if (db.getErrorMessage() != null) {
      System.out.println("SQL-Fehler: " + db.getErrorMessage());
      db.close();
      return;
    }

    QueryResult qr = db.getCurrentQueryResult();
    String[] spalten = qr.getColumnNames();
    String[][] daten = qr.getData();

    System.out.println("Spalten: " + spalten[0] + " | " + spalten[1] + " | " + spalten[2] + " | " + spalten[3]);
    System.out.println("Treffer: " + qr.getRowCount());
    for (int i = 0; i < qr.getRowCount(); i++) {
      System.out.println(daten[i][0] + ": " + daten[i][1] + " (" + daten[i][2] + ", " + daten[i][3] + ")");
    }

    // 2. Neue Ausleihe per INSERT in die Live-Datenbank eintragen
    db.executeStatement(
      "INSERT INTO ausleihen (buch_id, schueler, datum) VALUES (2, 'Clara (Q1)', '2026-09-20')"
    );
    if (db.getErrorMessage() != null) {
      System.out.println("INSERT-Fehler: " + db.getErrorMessage());
    } else {
      db.executeStatement("SELECT COUNT(*) AS anzahl FROM ausleihen");
      QueryResult countQr = db.getCurrentQueryResult();
      System.out.println("Ausleihen gesamt nach INSERT: " + countQr.getData()[0][0]);
    }

    db.close();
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
