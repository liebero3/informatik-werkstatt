import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ORACLE_TIMEOUT_MS,
  isJavaOracleAvailable,
  resolveLocalJdk,
  WarmJavaOracle,
} from "../../../../tools/java-oracle/oracle-client.js";
import { JavaLanguageService } from "../lsp/index.js";
import { VmTrapKind } from "../vm/index.js";
import {
  compileAndRunJavaWithStdlib,
  runJUnitTests,
  type JavaDatabasePort,
} from "./index.js";

interface Q2OracleCase {
  readonly name: string;
  readonly mainSource: string;
}

const Q2_ORACLE_CASES: readonly Q2OracleCase[] = [
  {
    name: "ArrayList<String>: add, add(idx), get, set, remove(idx), remove(obj), contains, indexOf, clear, toString",
    mainSource: `
      import java.util.ArrayList;

      public class Main {
        public static void main(String[] args) {
          ArrayList<String> list = new ArrayList<>();
          System.out.println("empty=" + list.isEmpty() + " size=" + list.size() + " str=" + list);

          list.add("B");
          list.add("D");
          list.add(0, "A");
          list.add(2, "C");
          list.add(null);
          System.out.println("afterAdd=" + list + " size=" + list.size());
          System.out.println("get2=" + list.get(2) + " idxNull=" + list.indexOf(null));
          System.out.println("containsC=" + list.contains("C") + " containsZ=" + list.contains("Z"));

          String prev = list.set(1, "B2");
          System.out.println("setPrev=" + prev + " list=" + list);

          String removedIdx = list.remove(2);
          boolean removedObj = list.remove("B2");
          boolean removedMiss = list.remove("MISSING");
          System.out.println("remIdx=" + removedIdx + " remObj=" + removedObj + " remMiss=" + removedMiss);
          System.out.println("afterRem=" + list);

          // Grow past initial capacity of 0
          ArrayList<String> grown = new ArrayList<>(0);
          for (int i = 0; i < 15; i++) {
            grown.add("item" + i);
          }
          System.out.println("grownSize=" + grown.size() + " first=" + grown.get(0) + " last=" + grown.get(14));

          list.clear();
          System.out.println("cleared=" + list.isEmpty() + " str=" + list);
        }
      }
    `,
  },
  {
    name: "ArrayList<Integer>: autoboxing, arithmetic unboxing, remove(int) vs remove(Integer)",
    mainSource: `
      import java.util.ArrayList;

      public class Main {
        public static void main(String[] args) {
          ArrayList<Integer> nums = new ArrayList<>();
          nums.add(10);
          nums.add(20);
          nums.add(30);
          nums.add(1, 15);
          System.out.println("nums=" + nums);

          int sum = 0;
          for (int i = 0; i < nums.size(); i++) {
            sum = sum + nums.get(i);
          }
          System.out.println("sum=" + sum);
          System.out.println("contains20=" + nums.contains(Integer.valueOf(20)) + " idx30=" + nums.indexOf(Integer.valueOf(30)));

          int old = nums.set(0, 100);
          int byIdx = nums.remove(1);
          boolean byObj = nums.remove(Integer.valueOf(30));
          System.out.println("old=" + old + " byIdx=" + byIdx + " byObj=" + byObj + " final=" + nums);
        }
      }
    `,
  },
  {
    name: "HashMap<String, Integer>: put, overwrite, get, getOrDefault, containsKey, remove, null key, resize > 32",
    mainSource: `
      import java.util.HashMap;

      public class Main {
        public static void main(String[] args) {
          HashMap<String, Integer> map = new HashMap<>();
          System.out.println("empty=" + map.isEmpty() + " size=" + map.size() + " str=" + map);

          Integer prev1 = map.put("Ada", 95);
          Integer prev2 = map.put("Ada", 100);
          System.out.println("prev1=" + prev1 + " prev2=" + prev2 + " ada=" + map.get("Ada"));
          System.out.println("singleStr=" + map);

          map.put(null, 42);
          System.out.println("nullKey=" + map.get(null) + " hasNull=" + map.containsKey(null));
          Integer oldNull = map.put(null, 99);
          System.out.println("oldNull=" + oldNull + " newNull=" + map.get(null));

          map.put("NullVal", null);
          System.out.println("hasNullVal=" + map.containsKey("NullVal") + " getOrDef=" + map.getOrDefault("NullVal", -1));
          System.out.println("missingDef=" + map.getOrDefault("Missing", -7));

          Integer remAda = map.remove("Ada");
          Integer remNull = map.remove(null);
          Integer remMiss = map.remove("Ghost");
          System.out.println("remAda=" + remAda + " remNull=" + remNull + " remMiss=" + remMiss + " size=" + map.size());

          // Resize past 16 -> 32 -> 64 buckets (50 entries)
          map.clear();
          for (int i = 0; i < 50; i++) {
            map.put("key_" + i, i * 3);
          }
          System.out.println("resizedSize=" + map.size());
          int verified = 0;
          for (int i = 0; i < 50; i++) {
            Integer v = map.get("key_" + i);
            if (v != null && v == i * 3) {
              verified = verified + 1;
            }
          }
          System.out.println("verified=" + verified);

          map.clear();
          System.out.println("afterClear=" + map.isEmpty() + " size=" + map.size());
        }
      }
    `,
  },
  {
    name: "StringBuilder: fluent chaining, mixed primitives, reverse, delete, insert, charAt, null",
    mainSource: `
      public class Main {
        public static void main(String[] args) {
          StringBuilder sb = new StringBuilder();
          sb.append("Hi")
            .append(' ')
            .append(42)
            .append('|')
            .append(9000000000L)
            .append('|')
            .append(3.5)
            .append('|')
            .append(true)
            .append('|')
            .append((String) null);
          System.out.println("chain=" + sb.toString() + " len=" + sb.length());
          System.out.println("ch0=" + sb.charAt(0) + " ch3=" + sb.charAt(3));

          StringBuilder sb2 = new StringBuilder("ABCDEF");
          sb2.insert(3, "--").delete(1, 3);
          System.out.println("edit=" + sb2.toString());
          sb2.reverse();
          System.out.println("rev=" + sb2.toString());

          StringBuilder sb3 = new StringBuilder("Hello World");
          sb3.delete(5, 999);
          System.out.println("delPastEnd=" + sb3.toString());
        }
      }
    `,
  },
  {
    name: "Integer boxing/unboxing regression: Object.equals(int), instanceof/cast Integer, array len/idx, switch(Integer), ternary",
    mainSource: `
      public class Main {
        public static void main(String[] args) {
          // 1. Object.equals(int)
          Integer a = Integer.valueOf(42);
          Object oa = a;
          System.out.println("eq=" + a.equals(42) + "," + a.equals(99) + "," + oa.equals(42));

          // 2. instanceof Integer & (Integer) cast
          Object strObj = "hello";
          System.out.println("inst=" + (oa instanceof Integer) + "," + (strObj instanceof Integer));
          Integer castBack = (Integer) oa;
          System.out.println("cast=" + (castBack + 8));

          // 3. Array length & index of type Integer (load, store, ++, +=)
          Integer len = 4;
          int[] arr = new int[len];
          Integer idx = 2;
          arr[idx] = 10;
          arr[idx]++;
          arr[idx] += 5;
          System.out.println("arr=" + arr.length + ":" + arr[idx]);

          // 4. switch (Integer) statement & expression
          Integer swVal = Integer.valueOf(200);
          String swStmt = "miss";
          switch (swVal) {
            case 100 -> swStmt = "hundred";
            case 200 -> swStmt = "two-hundred";
            default -> swStmt = "other";
          }
          int swExpr = switch (swVal) {
            case 200 -> 2000;
            default -> -1;
          };
          System.out.println("sw=" + swStmt + ":" + swExpr);

          // 5. Ternary boolean ? Integer : int (unboxing promotion)
          int tVal = true ? Integer.valueOf(5) : 0;
          System.out.println("tern=" + tVal);
        }
      }
    `,
  },
  {
    name: "int -> Object boxing & Integer compound +=: contains(int), indexOf(int), HashMap<Integer, String>, Object o = 42, remove(int) vs remove(Integer)",
    mainSource: `
      import java.util.ArrayList;
      import java.util.HashMap;

      public class Main {
        public static void main(String[] args) {
          ArrayList<Integer> xs = new ArrayList<>();
          xs.add(10);
          xs.add(20);
          xs.add(30);
          System.out.println("contains=" + xs.contains(20) + " idx=" + xs.indexOf(20));

          int sum = 0;
          for (int i = 0; i < xs.size(); i++) {
            sum += xs.get(i);
          }
          System.out.println("sum=" + sum);

          // remove(0) removes by index (10), remove(Integer.valueOf(20)) removes by value (20)
          int byIdx = xs.remove(0);
          boolean byVal = xs.remove(Integer.valueOf(20));
          System.out.println("rem=" + byIdx + ":" + byVal + " rest=" + xs);

          HashMap<Integer, String> map = new HashMap<>();
          map.put(1, "one");
          map.put(2, "two");
          System.out.println("map=" + map.get(1) + ":" + map.containsKey(2) + ":" + map.remove(1) + ":" + map.size());

          Object o = 42;
          System.out.println("obj=" + o + ":" + (o instanceof Integer));
        }
      }
    `,
  },
];

describe("Q2 Collections & StringBuilder — OpenJDK 25.0.5 Differential Oracle", { timeout: ORACLE_TIMEOUT_MS }, () => {
  const oracleAvailable = isJavaOracleAvailable();
  let oracle: WarmJavaOracle | null = null;

  beforeAll(async () => {
    if (oracleAvailable) {
      const jdk = resolveLocalJdk();
      expect(jdk).not.toBeNull();
      oracle = new WarmJavaOracle();
      await oracle.start();
    }
  }, ORACLE_TIMEOUT_MS);

  afterAll(async () => {
    if (oracle) {
      await oracle.stop();
    }
  });

  for (const tc of Q2_ORACLE_CASES) {
    it(tc.name, async () => {
      const vmRes = compileAndRunJavaWithStdlib(tc.mainSource);
      expect(vmRes.compiled, vmRes.stderr || JSON.stringify(vmRes.diagnostics)).toBe(true);
      expect(vmRes.exitStatus, vmRes.trap?.message).toBe("ok");

      if (oracle) {
        const ref = await oracle.runCase({
          files: [{ name: "Main.java", source: tc.mainSource }],
          mainClass: "Main",
        });
        expect(ref.compiled, JSON.stringify(ref)).toBe(true);
        expect(ref.exception, ref.exception ?? "").toBeNull();
        expect(vmRes.stdout).toBe(ref.stdout);
      }
    });
  }

  /** A map whose keys run code of the learner. */
  const ownKeys = (hashCode: string, equals: string, statements = ""): string => `
    import java.util.HashMap;
    class Key {
      static int asked = 0;
      int id;
      Key(int id) { this.id = id; }
      public int hashCode() { ${hashCode} }
      public boolean equals(Object o) { asked++; ${equals} }
    }
    public class Main {
      public static void main(String[] args) {
        HashMap<Key, Integer> m = new HashMap<>();
        for (int i = 0; i < 20; i++) m.put(new Key(i), i);
        ${statements}
        System.out.println(m.get(new Key(7)) + " " + m.size());
      }
    }
  `;
  const SAME_ID = "return o instanceof Key && ((Key) o).id == id;";

  it("ends at the step limit when hashCode or equals of a key never ends", () => {
    for (const source of [
      ownKeys("while (true) { }", SAME_ID),
      ownKeys("return 1;", "while (asked > 0) { } return false;"),
    ]) {
      expect(compileAndRunJavaWithStdlib(source, { stepBudget: 50_000 }).exitStatus).toBe("step_limit");
    }
  });

  it("reports a runtime error in hashCode or equals of a key at its line", () => {
    const divide = compileAndRunJavaWithStdlib(ownKeys("return 10 / (id - 3);", SAME_ID));
    expect(divide.exitStatus).toBe("trap");
    expect(divide.trap?.kind).toBe(VmTrapKind.ArithmeticException);
    const endless = compileAndRunJavaWithStdlib(ownKeys("return hashCode();", SAME_ID));
    expect(endless.trap?.kind).toBe(VmTrapKind.StackOverflowError);
  });

  it("steps back through hashCode and equals of a key", () => {
    const res = compileAndRunJavaWithStdlib(ownKeys("return id % 4;", SAME_ID), {
      debug: true,
      deltaRingCapacity: 100_000,
    });
    expect(res.stdout).toBe("7 20\n");
    const vm = res.vm!;
    while (vm.stepBack());
    expect(vm.executedSteps).toBe(0);
    expect(vm.runDebug().trap ?? null).toBeNull();
    expect(res.runtime!.getStdout()).toBe("7 20\n7 20\n");
  });

  it("HashMap.keys() returns all keys as ArrayList<K>", () => {
    const res = compileAndRunJavaWithStdlib(`
      public class Main {
        public static void main(String[] args) {
          HashMap<String, Integer> m = new HashMap<>();
          m.put("a", 1);
          m.put("b", 2);
          m.put("c", 3);
          ArrayList<String> ks = m.keys();
          System.out.println("count=" + ks.size()
            + " hasA=" + ks.contains("a")
            + " hasB=" + ks.contains("b")
            + " hasC=" + ks.contains("c"));
        }
      }
    `);
    expect(res.compiled, JSON.stringify(res.diagnostics)).toBe(true);
    expect(res.exitStatus, res.trap?.message).toBe("ok");
    expect(res.stdout).toBe("count=3 hasA=true hasB=true hasC=true\n");
  });

  it("knows that nothing can extend StringBuilder and Scanner, like in Java", () => {
    const headlines = (type: string): readonly string[] =>
      compileAndRunJavaWithStdlib(`
        import java.util.*;
        interface I { }
        public class Main { public static void main(String[] args) { ${type} value = null; System.out.println(value instanceof I); } }
      `).diagnostics.map((d) => d.headline);
    expect(headlines("StringBuilder")).toEqual(["Typfehler: 'StringBuilder' passt nicht zu erwartetem Typ 'I'."]);
    expect(headlines("Scanner")).toEqual(["Typfehler: 'Scanner' passt nicht zu erwartetem Typ 'I'."]);
    expect(headlines("ArrayList<String>")).toEqual([]);
  });

  it("ArrayList and StringBuilder trap IndexOutOfBoundsException on invalid indices", () => {
    const badCalls: Record<string, readonly string[]> = {
      IndexOutOfBoundsException: [
        `ArrayList<String> l = new ArrayList<>(); l.get(0);`,
        `ArrayList<String> l = new ArrayList<>(); l.add("a"); l.get(-1);`,
        `ArrayList<String> l = new ArrayList<>(); l.add("a"); l.set(1, "b");`,
        `ArrayList<String> l = new ArrayList<>(); l.remove(0);`,
        `ArrayList<String> l = new ArrayList<>(); l.add(1, "x");`,
      ],
      StringIndexOutOfBoundsException: [
        `StringBuilder sb = new StringBuilder("hi"); sb.charAt(2);`,
        `StringBuilder sb = new StringBuilder("hi"); sb.delete(2, 1);`,
        `StringBuilder sb = new StringBuilder("hi"); sb.insert(5, "x");`,
      ],
    };

    for (const [kind, stmt] of Object.entries(badCalls).flatMap(([k, calls]) => calls.map((call) => [k, call]))) {
      const res = compileAndRunJavaWithStdlib(`
        public class Main {
          public static void main(String[] args) {
            ${stmt}
          }
        }
      `);
      expect(res.compiled, JSON.stringify(res.diagnostics)).toBe(true);
      expect(res.exitStatus).toBe("trap");
      expect(res.trap?.kind).toBe(kind);
    }
  });

  it("switch((Integer) null) and ternary (true ? (Integer) null : 0) trap NullPointerException like OpenJDK 25", async () => {
    const npeCases = [
      `
        public class Main {
          public static void main(String[] args) {
            Integer x = null;
            switch (x) {
              case 1 -> System.out.println("one");
              default -> System.out.println("def");
            }
          }
        }
      `,
      `
        public class Main {
          public static void main(String[] args) {
            Integer x = null;
            int y = true ? x : 0;
            System.out.println(y);
          }
        }
      `,
    ];

    for (const src of npeCases) {
      const vmRes = compileAndRunJavaWithStdlib(src);
      expect(vmRes.compiled, vmRes.stderr || JSON.stringify(vmRes.diagnostics)).toBe(true);
      expect(vmRes.exitStatus).toBe("trap");
      expect(vmRes.trap?.kind).toBe(VmTrapKind.NullPointerException);

      if (oracle) {
        const ref = await oracle.runCase({
          files: [{ name: "Main.java", source: src }],
          mainClass: "Main",
        });
        expect(ref.compiled, JSON.stringify(ref)).toBe(true);
        expect(ref.exception).toContain("NullPointerException");
      }
    }
  });

  it("user-declared ArrayList, Server, and QueryResult opt out of coupled stdlib bundles cleanly", () => {
    const cases = [
      {
        src: `
          class ArrayList { String custom() { return "user-al"; } }
          public class Main {
            public static void main(String[] args) {
              System.out.println(new ArrayList().custom());
            }
          }
        `,
        expected: "user-al\n",
      },
      {
        src: `
          class Server { String custom() { return "user-server"; } }
          public class Main {
            public static void main(String[] args) {
              System.out.println(new Server().custom());
            }
          }
        `,
        expected: "user-server\n",
      },
      {
        src: `
          class QueryResult { String custom() { return "user-qr"; } }
          public class Main {
            public static void main(String[] args) {
              System.out.println(new QueryResult().custom());
            }
          }
        `,
        expected: "user-qr\n",
      },
    ];
    for (const tc of cases) {
      const res = compileAndRunJavaWithStdlib(tc.src);
      expect(res.compiled, res.stderr || JSON.stringify(res.diagnostics)).toBe(true);
      expect(res.exitStatus, res.trap?.message).toBe("ok");
      expect(res.stdout).toBe(tc.expected);
    }
  });
});

describe("NRW Q2 DatabaseConnector & QueryResult Bridge", () => {
  it("executes SELECT, DDL, error path, null SQL, and close() cleanly via injected JavaDatabasePort", () => {
    const executedSql: string[] = [];
    let closedCount = 0;

    const mockPort: JavaDatabasePort = {
      executeStatement(sql: string) {
        executedSql.push(sql);
        if (sql.startsWith("SELECT")) {
          return {
            ok: true,
            columnNames: ["id", "name", "note"],
            columnTypes: ["INTEGER", "TEXT", "TEXT"],
            data: [
              ["1", "Ada", null],
              ["2", "Alan", "Turing"],
            ],
          };
        }
        if (sql.startsWith("INSERT")) {
          return { ok: true };
        }
        return {
          ok: false,
          errorMessage: "Syntaxfehler bei: " + sql,
        };
      },
      close() {
        closedCount++;
      },
    };

    const res = compileAndRunJavaWithStdlib(
      `
      public class Main {
        public static void main(String[] args) {
          DatabaseConnector db = new DatabaseConnector("localhost", 5432, "schule", "user", "pw");
          db.executeStatement("SELECT id, name, note FROM students");
          System.out.println("err1=" + db.getErrorMessage());
          QueryResult qr = db.getCurrentQueryResult();
          System.out.println("rows=" + qr.getRowCount() + " cols=" + qr.getColumnCount());
          System.out.println("h0=" + qr.getColumnNames()[0] + ":" + qr.getColumnTypes()[0]);
          System.out.println("r0=" + qr.getData()[0][1] + ":" + qr.getData()[0][2]);
          System.out.println("r1=" + qr.getData()[1][1] + ":" + qr.getData()[1][2]);

          db.executeStatement("INSERT INTO students VALUES (3, 'Grace')");
          System.out.println("dmlQr=" + db.getCurrentQueryResult() + " dmlErr=" + db.getErrorMessage());

          db.executeStatement("BROKEN SQL");
          System.out.println("badQr=" + db.getCurrentQueryResult() + " badErr=" + db.getErrorMessage());

          db.executeStatement(null);
          System.out.println("nullSqlErr=" + (db.getErrorMessage() != null));

          db.close();
          db.executeStatement("SELECT 1");
          System.out.println("afterCloseQr=" + db.getCurrentQueryResult() + " afterCloseErr=" + (db.getErrorMessage() != null));
        }
      }
      `,
      { databasePort: mockPort },
    );

    expect(res.compiled, JSON.stringify(res.diagnostics)).toBe(true);
    expect(res.exitStatus, res.trap?.message).toBe("ok");
    expect(res.stdout).toBe(
      [
        "err1=null",
        "rows=2 cols=3",
        "h0=id:INTEGER",
        "r0=Ada:null",
        "r1=Alan:Turing",
        "dmlQr=null dmlErr=null",
        "badQr=null badErr=Syntaxfehler bei: BROKEN SQL",
        "nullSqlErr=true",
        "afterCloseQr=null afterCloseErr=true",
      ].join("\n") + "\n",
    );
    expect(executedSql).toEqual([
      "SELECT id, name, note FROM students",
      "INSERT INTO students VALUES (3, 'Grace')",
      "BROKEN SQL",
    ]);
    expect(closedCount).toBe(1);
  });

  it("sets German errorMessage cleanly when no databasePort is configured", () => {
    const res = compileAndRunJavaWithStdlib(`
      public class Main {
        public static void main(String[] args) {
          DatabaseConnector db = new DatabaseConnector("localhost", 3306, "demo", "u", "p");
          db.executeStatement("SELECT 1");
          System.out.println("qr=" + db.getCurrentQueryResult());
          System.out.println("err=" + db.getErrorMessage());
        }
      }
    `);
    expect(res.compiled, JSON.stringify(res.diagnostics)).toBe(true);
    expect(res.exitStatus).toBe("ok");
    expect(res.stdout).toBe("qr=null\nerr=Keine Datenbankverbindung konfiguriert.\n");
  });

  it("forwards databasePort through runJUnitTests", () => {
    const port: JavaDatabasePort = {
      executeStatement: () => ({
        ok: true,
        columnNames: ["cnt"],
        columnTypes: ["INTEGER"],
        data: [["7"]],
      }),
    };
    const report = runJUnitTests(
      `
      import static org.junit.jupiter.api.Assertions.*;
      public class DbTest {
        @Test
        void readsRowCount() {
          DatabaseConnector db = new DatabaseConnector("", 0, "test", "", "");
          db.executeStatement("SELECT 7 AS cnt");
          assertNull(db.getErrorMessage());
          assertEquals("7", db.getCurrentQueryResult().getData()[0][0]);
        }
      }
      `,
      { databasePort: port },
    );
    expect(report.compiled, JSON.stringify(report.diagnostics)).toBe(true);
    expect(report.passed).toBe(1);
    expect(report.failed).toBe(0);
  });

  it("swallows throwing databasePort.close() without crashing the VM", () => {
    const throwingPort: JavaDatabasePort = {
      executeStatement: () => ({ ok: true }),
      close() {
        throw new Error("Simulated close failure");
      },
    };
    const res = compileAndRunJavaWithStdlib(
      `
      public class Main {
        public static void main(String[] args) {
          DatabaseConnector db = new DatabaseConnector("localhost", 0, "demo", "", "");
          db.close();
          System.out.println("closed-ok");
        }
      }
      `,
      { databasePort: throwingPort },
    );
    expect(res.compiled, res.stderr || JSON.stringify(res.diagnostics)).toBe(true);
    expect(res.exitStatus, res.trap?.message).toBe("ok");
    expect(res.stdout).toBe("closed-ok\n");
  });
});

describe("NRW Q2 Client & Server Deterministic In-Memory Network Simulation", () => {
  it("runs an Echo-Server and Multi-Client Chat-Server with send, sendToAll, closeConnection, close", () => {
    const res = compileAndRunJavaWithStdlib(`
      class ChatServer extends Server {
        public ChatServer(int port) {
          super(port);
        }

        public void processNewConnection(String ip, int port) {
          System.out.println("SRV:JOIN:" + ip + ":" + port);
          send(ip, port, "WELCOME");
        }

        public void processMessage(String ip, int port, String msg) {
          System.out.println("SRV:MSG:" + port + ":" + msg);
          if (msg.equals("ECHO")) {
            send(ip, port, "PONG");
          } else if (msg.equals("KICK")) {
            closeConnection(ip, port);
          } else {
            sendToAll("BROADCAST:" + msg);
          }
        }

        public void processClosingConnection(String ip, int port) {
          System.out.println("SRV:LEAVE:" + ip + ":" + port);
        }
      }

      class ChatClient extends Client {
        String name;

        public ChatClient(String name, String ip, int port) {
          super(ip, port);
          this.name = name;
        }

        public void processMessage(String msg) {
          String label = this.name != null ? this.name : "INIT";
          System.out.println("CLI:" + label + ":" + msg);
        }
      }

      public class Main {
        public static void main(String[] args) {
          ChatServer srv = new ChatServer(8080);
          System.out.println("open=" + srv.isOpen());

          ChatClient alice = new ChatClient("Alice", "127.0.0.1", 8080);
          ChatClient bob = new ChatClient("Bob", "127.0.0.1", 8080);
          System.out.println("conn=" + alice.isConnected() + "," + bob.isConnected());

          alice.send("ECHO");
          bob.send("Hallo alle!");
          alice.send("KICK");
          System.out.println("afterKick=" + alice.isConnected() + "," + bob.isConnected());

          // Disconnected client sends nothing
          alice.send("IGNORED");

          bob.close();
          System.out.println("afterBobClose=" + bob.isConnected());

          srv.close();
          System.out.println("openAfter=" + srv.isOpen());

          // Connecting to closed server stays disconnected
          ChatClient late = new ChatClient("Late", "127.0.0.1", 8080);
          System.out.println("lateConn=" + late.isConnected());
        }
      }
    `);

    expect(res.compiled, JSON.stringify(res.diagnostics)).toBe(true);
    expect(res.exitStatus, res.trap?.message).toBe("ok");
    expect(res.stdout).toBe(
      [
        "open=true",
        "SRV:JOIN:127.0.0.1:50000",
        "CLI:INIT:WELCOME",
        "SRV:JOIN:127.0.0.1:50001",
        "CLI:INIT:WELCOME",
        "conn=true,true",
        "SRV:MSG:50000:ECHO",
        "CLI:Alice:PONG",
        "SRV:MSG:50001:Hallo alle!",
        "CLI:Alice:BROADCAST:Hallo alle!",
        "CLI:Bob:BROADCAST:Hallo alle!",
        "SRV:MSG:50000:KICK",
        "SRV:LEAVE:127.0.0.1:50000",
        "afterKick=false,true",
        "SRV:LEAVE:127.0.0.1:50001",
        "afterBobClose=false",
        "openAfter=false",
        "lateConn=false",
      ].join("\n") + "\n",
    );
  });

  it("handles deep ping-pong exchanges iteratively without StackOverflowError", () => {
    const res = compileAndRunJavaWithStdlib(`
      class PingServer extends Server {
        int count;
        public PingServer(int port) {
          super(port);
          this.count = 0;
        }
        public void processNewConnection(String ip, int port) {}
        public void processMessage(String ip, int port, String msg) {
          this.count = this.count + 1;
          if (this.count < 200) {
            send(ip, port, "PONG");
          }
        }
        public void processClosingConnection(String ip, int port) {}
      }

      class PingClient extends Client {
        int replies;
        public PingClient(String ip, int port) {
          super(ip, port);
          this.replies = 0;
        }
        public void processMessage(String msg) {
          this.replies = this.replies + 1;
          send("PING");
        }
      }

      public class Main {
        public static void main(String[] args) {
          PingServer s = new PingServer(9000);
          PingClient c = new PingClient("127.0.0.1", 9000);
          c.send("PING");
          System.out.println("srvCount=" + s.count + " cliReplies=" + c.replies);
        }
      }
    `);

    expect(res.compiled, JSON.stringify(res.diagnostics)).toBe(true);
    expect(res.exitStatus, res.trap?.message).toBe("ok");
    expect(res.stdout).toBe("srvCount=200 cliReplies=199\n");
  });

  it("goes on after an exception in processMessage() that the program catches", () => {
    const res = compileAndRunJavaWithStdlib(`
      class S extends Server {
        S() { super(80); }
        public void processNewConnection(String ip, int port) { }
        public void processMessage(String ip, int port, String m) { send(ip, port, "doppelt: " + 2 * Integer.parseInt(m)); }
        public void processClosingConnection(String ip, int port) { }
      }
      class C extends Client {
        C() { super("127.0.0.1", 80); }
        public void processMessage(String m) { System.out.println(m); }
      }
      public class Main {
        public static void main(String[] args) {
          new S();
          C c = new C();
          try { c.send("x"); } catch (NumberFormatException e) { System.out.println("keine Zahl"); }
          c.send("4");
        }
      }
    `);
    expect(res.stdout).toBe("keine Zahl\ndoppelt: 8\n");
  });

  it("clears leftover ping-pong events after maxEvents cap and skips delivery after closeConnection", () => {
    const res = compileAndRunJavaWithStdlib(`
      class StormServer extends Server {
        boolean stormMode;
        int afterCount;

        public StormServer(int port) {
          super(port);
          this.stormMode = true;
          this.afterCount = 0;
        }

        public void processNewConnection(String ip, int port) {}

        public void processMessage(String ip, int port, String msg) {
          if (this.stormMode) {
            send(ip, port, "PONG");
            send(ip, port, "PONG");
          } else if (msg.equals("CLOSE_AFTER_SEND")) {
            send(ip, port, "SHOULD_NOT_ARRIVE");
            closeConnection(ip, port);
          } else {
            this.afterCount = this.afterCount + 1;
            System.out.println("AFTER:" + msg);
          }
        }

        public void processClosingConnection(String ip, int port) {}
      }

      class StormClient extends Client {
        StormServer srv;
        int postCloseMsgs;

        public StormClient(StormServer srv, String ip, int port) {
          super(ip, port);
          this.srv = srv;
          this.postCloseMsgs = 0;
        }

        public void processMessage(String msg) {
          if (this.srv.stormMode) {
            send("PING");
          } else {
            this.postCloseMsgs = this.postCloseMsgs + 1;
            System.out.println("UNEXPECTED:" + msg);
          }
        }
      }

      public class Main {
        public static void main(String[] args) {
          StormServer s = new StormServer(9100);
          StormClient c = new StormClient(s, "127.0.0.1", 9100);
          // Trigger unbounded ping-pong storm that hits maxEvents cap
          c.send("PING");
          // Turn off storm mode: queue must be empty, so only CLEAN arrives
          s.stormMode = false;
          c.send("CLEAN");
          // Enqueue server->client message and immediately closeConnection: client must NOT receive it
          c.send("CLOSE_AFTER_SEND");
          System.out.println("done=" + s.afterCount + ":" + c.postCloseMsgs + ":" + c.isConnected());
        }
      }
    `, { stepBudget: 25_000_000 });

    expect(res.compiled, res.stderr || JSON.stringify(res.diagnostics)).toBe(true);
    expect(res.exitStatus, res.trap?.message).toBe("ok");
    expect(res.stdout).toBe("AFTER:CLEAN\ndone=1:0:false\n");
  });
});

describe("JavaLanguageService LSP — Q2 Stdlib Completions & Hover", () => {
  it("completes ArrayList<String> members with substituted String return types", () => {
    const lsp = new JavaLanguageService();
    const source = `
      public class Main {
        public static void main(String[] args) {
          ArrayList<String> xs = new ArrayList<>();
          xs.
        }
      }
    `;
    const offset = source.indexOf("xs.") + 3;
    const items = lsp.getCompletions("ws:///Main.java", source, offset);

    const byLabel = new Map(items.map((i) => [`${i.label}:${i.detail}`, i]));
    expect(items.some((i) => i.label === "add")).toBe(true);
    expect(items.some((i) => i.label === "size" && i.detail === "int size()")).toBe(true);
    expect(byLabel.has("get:String get(int index)")).toBe(true);
    expect(byLabel.has("set:String set(int index, String element)")).toBe(true);
    expect(byLabel.has("remove:String remove(int index)")).toBe(true);
    expect(items.find((i) => i.label === "get")?.documentationDe).toContain("Index");
  });

  it("completes HashMap<String, Integer>, StringBuilder, DatabaseConnector, QueryResult, Client, Server without internal $ leaks", () => {
    const lsp = new JavaLanguageService();

    const mapSrc = `
      public class Main {
        public static void main(String[] args) {
          HashMap<String, Integer> scores = new HashMap<>();
          scores.
        }
      }
    `;
    const mapItems = lsp.getCompletions("ws:///Map.java", mapSrc, mapSrc.indexOf("scores.") + 7);
    expect(mapItems.some((i) => i.label === "get" && i.detail === "Integer get(Object key)")).toBe(true);
    expect(mapItems.some((i) => i.label === "put" && i.detail === "Integer put(String key, Integer value)")).toBe(true);
    expect(mapItems.some((i) => i.label === "keys" && i.detail === "ArrayList<String> keys()")).toBe(true);

    const srvSrc = `
      class MyServer extends Server {
        MyServer() { super(80); }
        public void processNewConnection(String ip, int p) { this. }
        public void processMessage(String ip, int p, String m) {}
        public void processClosingConnection(String ip, int p) {}
      }
    `;
    const srvItems = lsp.getCompletions("ws:///Srv.java", srvSrc, srvSrc.indexOf("this.") + 5);
    expect(srvItems.some((i) => i.label === "send")).toBe(true);
    expect(srvItems.some((i) => i.label === "sendToAll")).toBe(true);
    expect(srvItems.some((i) => i.label.startsWith("$"))).toBe(false);

    const lexSrc = `
      public class Main {
        public static void main(String[] args) {
          D
        }
      }
    `;
    const lexItems = lsp.getCompletions("ws:///Lex.java", lexSrc, lexSrc.indexOf("          D") + 11);
    expect(lexItems.some((i) => i.label === "DatabaseConnector")).toBe(true);
    expect(lexItems.some((i) => i.label.startsWith("$"))).toBe(false);
  });
});
