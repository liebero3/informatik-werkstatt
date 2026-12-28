import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ORACLE_TIMEOUT_MS,
  isJavaOracleAvailable,
  resolveLocalJdk,
} from "../../../../tools/java-oracle/oracle-client.js";
import { VmTrapKind, VmYield } from "../vm/index.js";
import { compileAndRunJavaWithStdlib } from "./index.js";

function runOnOpenJdk(source: string, stdin = ""): { stdout: string; exitCode: number; stderr: string } {
  const jdk = resolveLocalJdk();
  if (!jdk) {
    throw new Error("OpenJDK is not available");
  }
  const dir = mkdtempSync(join(tmpdir(), "oide-scanner-oracle-"));
  try {
    const file = join(dir, "Main.java");
    writeFileSync(file, source, "utf8");
    execFileSync(jdk.javacBin, ["--release", "21", file], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 15_000,
    });
    try {
      const stdout = execFileSync(
        jdk.javaBin,
        ["-Duser.language=en", "-Duser.country=US", "-cp", dir, "Main"],
        {
          input: stdin,
          encoding: "utf8",
          stdio: ["pipe", "pipe", "pipe"],
          timeout: 10_000,
        },
      );
      return { stdout, exitCode: 0, stderr: "" };
    } catch (err: unknown) {
      const e = err as { status?: number; stdout?: string; stderr?: string };
      return {
        stdout: String(e.stdout ?? ""),
        exitCode: e.status ?? 1,
        stderr: String(e.stderr ?? ""),
      };
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

interface ScannerOracleCase {
  readonly name: string;
  readonly source: string;
  readonly stdin: string;
}

const ORACLE_CASES: readonly ScannerOracleCase[] = [
  {
    name: "Scanner(System.in): nextInt, nextDouble, nextBoolean, next, nextLine",
    stdin: "42 3.14 TRUE\nhello world\nsecond line\n",
    source: `
      import java.util.Scanner;

      public class Main {
        public static void main(String[] args) {
          Scanner sc = new Scanner(System.in);
          int n = sc.nextInt();
          double d = sc.nextDouble();
          boolean b = sc.nextBoolean();
          String rest = sc.nextLine();
          String line1 = sc.nextLine();
          String line2 = sc.nextLine();
          System.out.println("n=" + n + " d=" + d + " b=" + b);
          System.out.println("rest=[" + rest + "]");
          System.out.println("line1=[" + line1 + "]");
          System.out.println("line2=[" + line2 + "]");
          System.out.println("hasNextLine=" + sc.hasNextLine());
          sc.close();
        }
      }
    `,
  },
  {
    name: "Classic nextInt() followed by nextLine() leftover newline behavior",
    stdin: "17\nAda Lovelace\n2026\n",
    source: `
      import java.util.Scanner;

      public class Main {
        public static void main(String[] args) {
          Scanner sc = new Scanner(System.in);
          int age = sc.nextInt();
          String empty = sc.nextLine();
          String name = sc.nextLine();
          int year = sc.nextInt();
          System.out.println("age=" + age);
          System.out.println("emptyLen=" + empty.length());
          System.out.println("name=" + name);
          System.out.println("year=" + year);
          sc.close();
        }
      }
    `,
  },
  {
    name: "Scanner(String): whitespace tokenization across spaces, tabs, and newlines",
    stdin: "",
    source: `
      import java.util.Scanner;

      public class Main {
        public static void main(String[] args) {
          Scanner sc = new Scanner("  +10\\t-20\\n\\n  3.5e2  .25  False  word  ");
          System.out.println("hasInt1=" + sc.hasNextInt() + " v=" + sc.nextInt());
          System.out.println("hasInt2=" + sc.hasNextInt() + " v=" + sc.nextInt());
          System.out.println("hasInt3=" + sc.hasNextInt() + " hasDbl3=" + sc.hasNextDouble() + " v=" + sc.nextDouble());
          System.out.println("hasDbl4=" + sc.hasNextDouble() + " v=" + sc.nextDouble());
          System.out.println("hasBool=" + sc.hasNextBoolean() + " v=" + sc.nextBoolean());
          System.out.println("hasNext=" + sc.hasNext() + " v=" + sc.next());
          System.out.println("hasNextAfter=" + sc.hasNext());
          sc.close();
        }
      }
    `,
  },
  {
    name: "Scanner(System.in): CRLF line endings and EOF without trailing newline",
    stdin: "first\r\nsecond\r\nthird",
    source: `
      import java.util.Scanner;

      public class Main {
        public static void main(String[] args) {
          Scanner sc = new Scanner(System.in);
          int idx = 0;
          while (sc.hasNextLine()) {
            idx = idx + 1;
            System.out.println(idx + ":" + sc.nextLine());
          }
          sc.close();
        }
      }
    `,
  },
  {
    name: "Scanner(System.in): loop summing ints until non-int token",
    stdin: "5 10 15 stop 99\n",
    source: `
      import java.util.Scanner;

      public class Main {
        public static void main(String[] args) {
          Scanner sc = new Scanner(System.in);
          int sum = 0;
          while (sc.hasNextInt()) {
            sum = sum + sc.nextInt();
          }
          String stopper = sc.next();
          int after = sc.nextInt();
          System.out.println("sum=" + sum + " stopper=" + stopper + " after=" + after);
          sc.close();
        }
      }
    `,
  },
];

describe("java.util.Scanner Clean-Room stdlib", () => {
  describe.runIf(isJavaOracleAvailable())("OpenJDK bit-exact differential oracle", { timeout: ORACLE_TIMEOUT_MS }, () => {
    for (const tc of ORACLE_CASES) {
      it(tc.name, () => {
        const expected = runOnOpenJdk(tc.source, tc.stdin);
        expect(expected.exitCode).toBe(0);

        const actual = compileAndRunJavaWithStdlib(tc.source, { stdin: tc.stdin });
        expect(actual.compiled).toBe(true);
        expect(actual.exitStatus).toBe("ok");
        expect(actual.stdout).toBe(expected.stdout);
      });
    }

    it("throws InputMismatchException on invalid nextInt() just like OpenJDK", () => {
      const source = `
        import java.util.Scanner;

        public class Main {
          public static void main(String[] args) {
            Scanner sc = new Scanner("abc");
            int x = sc.nextInt();
            System.out.println(x);
          }
        }
      `;
      const expected = runOnOpenJdk(source);
      expect(expected.exitCode).not.toBe(0);
      expect(expected.stderr).toContain("InputMismatchException");

      const actual = compileAndRunJavaWithStdlib(source);
      expect(actual.compiled).toBe(true);
      expect(actual.exitStatus).toBe("trap");
      expect(actual.trap?.kind).toBe(VmTrapKind.InputMismatchException);
    });
  });

  it("supports stdinLines pre-buffered mode", () => {
    const source = `
      import java.util.Scanner;

      public class Main {
        public static void main(String[] args) {
          Scanner sc = new Scanner(System.in);
          System.out.print("Name: ");
          String name = sc.nextLine();
          System.out.print("Zahl: ");
          int n = sc.nextInt();
          System.out.println("Hallo " + name + ", doppelt=" + (n * 2));
        }
      }
    `;
    const res = compileAndRunJavaWithStdlib(source, {
      stdinLines: ["Ada", "21"],
    });
    expect(res.compiled).toBe(true);
    expect(res.exitStatus).toBe("ok");
    expect(res.stdout).toBe("Name: Zahl: Hallo Ada, doppelt=42\n");
  });

  it("supports synchronous onReadLine callback with prompt capture and EOF", () => {
    const prompts: string[] = [];
    const answers: (string | null)[] = ["Alice", "7", null];
    const source = `
      import java.util.Scanner;

      public class Main {
        public static void main(String[] args) {
          Scanner sc = new Scanner(System.in);
          System.out.print("Name? ");
          String name = sc.nextLine();
          System.out.print("Alter? ");
          int age = sc.nextInt();
          System.out.println(name + ":" + age);
          System.out.println("more=" + sc.hasNext());
        }
      }
    `;
    const res = compileAndRunJavaWithStdlib(source, {
      onReadLine: (prompt) => {
        prompts.push(prompt);
        return answers.shift() ?? null;
      },
    });
    expect(res.compiled).toBe(true);
    expect(res.exitStatus).toBe("ok");
    expect(prompts).toEqual(["Name? ", "Alter? ", ""]);
    expect(res.stdout).toBe("Name? Alter? Alice:7\nmore=false\n");
  });

  it("suspends with awaiting_input in interactiveInput mode and resumes seamlessly in runFast", () => {
    const source = `
      import java.util.Scanner;

      public class Main {
        public static void main(String[] args) {
          Scanner sc = new Scanner(System.in);
          System.out.print("Vorname: ");
          String first = sc.nextLine();
          System.out.print("Zahl: ");
          int num = sc.nextInt();
          System.out.println("Hi " + first + " #" + (num + 1));
        }
      }
    `;

    const r1 = compileAndRunJavaWithStdlib(source, { interactiveInput: true });
    expect(r1.compiled).toBe(true);
    expect(r1.exitStatus).toBe("awaiting_input");
    expect(r1.inputPrompt).toBe("Vorname: ");
    expect(r1.stdout).toBe("Vorname: ");
    expect(r1.vm).toBeDefined();
    expect(r1.runtime).toBeDefined();

    // Provide first line and resume
    r1.runtime!.provideInputLine("Grace");
    const r2 = r1.vm!.runFast();
    expect(r2.yield).toBe(VmYield.WaitingForInput);
    expect(r2.inputPrompt).toBe("Zahl: ");
    expect(r1.runtime!.getStdout()).toBe("Vorname: Zahl: ");

    // Provide second line and finish
    r1.runtime!.provideInputLine("41");
    const r3 = r1.vm!.runFast();
    expect(r3.yield).toBe(VmYield.Halted);
    expect(r1.runtime!.getStdout()).toBe("Vorname: Zahl: Hi Grace #42\n");
  });

  it("suspends and resumes cleanly in debug mode with stepBack()", () => {
    const source = `
      import java.util.Scanner;

      public class Main {
        public static void main(String[] args) {
          Scanner sc = new Scanner(System.in);
          int a = sc.nextInt();
          System.out.println(a * 3);
        }
      }
    `;
    const r1 = compileAndRunJavaWithStdlib(source, {
      interactiveInput: true,
      debug: true,
    });
    expect(r1.exitStatus).toBe("awaiting_input");
    r1.runtime!.provideInputLine("14");
    const r2 = r1.vm!.runDebug();
    expect(r2.yield).toBe(VmYield.Halted);
    expect(r1.runtime!.getStdout()).toBe("42\n");
    expect(r1.vm!.stepBack()).toBe(true);
  });

  it("throws NoSuchElementException on EOF for next(), nextLine(), nextInt()", () => {
    const rNext = compileAndRunJavaWithStdlib(`
      import java.util.Scanner;
      public class Main {
        public static void main(String[] args) {
          Scanner sc = new Scanner("   ");
          sc.next();
        }
      }
    `);
    expect(rNext.exitStatus).toBe("trap");
    expect(rNext.trap?.kind).toBe(VmTrapKind.NoSuchElementException);

    const rLine = compileAndRunJavaWithStdlib(`
      import java.util.Scanner;
      public class Main {
        public static void main(String[] args) {
          Scanner sc = new Scanner(System.in);
          sc.nextLine();
        }
      }
    `);
    expect(rLine.exitStatus).toBe("trap");
    expect(rLine.trap?.kind).toBe(VmTrapKind.NoSuchElementException);
  });

  it("throws InputMismatchException on invalid nextDouble() and nextBoolean()", () => {
    const rDbl = compileAndRunJavaWithStdlib(`
      import java.util.Scanner;
      public class Main {
        public static void main(String[] args) {
          Scanner sc = new Scanner("not-a-double");
          sc.nextDouble();
        }
      }
    `);
    expect(rDbl.exitStatus).toBe("trap");
    expect(rDbl.trap?.kind).toBe(VmTrapKind.InputMismatchException);

    const rBool = compileAndRunJavaWithStdlib(`
      import java.util.Scanner;
      public class Main {
        public static void main(String[] args) {
          Scanner sc = new Scanner("maybe");
          sc.nextBoolean();
        }
      }
    `);
    expect(rBool.exitStatus).toBe("trap");
    expect(rBool.trap?.kind).toBe(VmTrapKind.InputMismatchException);
  });

  it("throws IllegalStateException when used after close() and allows repeated close()", () => {
    const res = compileAndRunJavaWithStdlib(`
      import java.util.Scanner;
      public class Main {
        public static void main(String[] args) {
          Scanner sc = new Scanner("hello");
          sc.close();
          sc.close();
          sc.next();
        }
      }
    `);
    expect(res.compiled).toBe(true);
    expect(res.exitStatus).toBe("trap");
    expect(res.trap?.kind).toBe(VmTrapKind.IllegalStateException);
  });

  it("respects lexer opt-out when a student defines their own class named Scanner", () => {
    const res = compileAndRunJavaWithStdlib(`
      public class Scanner {
        public String scan() {
          return "custom-scanner";
        }
        public static void main(String[] args) {
          Scanner s = new Scanner();
          System.out.println(s.scan());
        }
      }
    `);
    expect(res.compiled).toBe(true);
    expect(res.exitStatus).toBe("ok");
    expect(res.stdout).toBe("custom-scanner\n");
  });
});
