import { expect, it } from "vitest";
import { startJavaDebugSession } from "./java-debugger.js";

const LOOPS = ["while", "do", "for", "for-init", "for-update", "for-all", "each"];
const KINDS = [...LOOPS, "if", "if-else", "switch", "arrow", "finally", "block"];

/** Place where a line may break. */
const BREAK = null;
/**
 * Text and, if it is code, the number of the part it belongs to. `inexact` text runs only if the
 * part does, but maybe not equally often.
 */
type Piece = readonly [text: string, part?: number, inexact?: "inexact"] | typeof BREAK;

/** Collects a program. Every part of it calls `c(part)`, which counts how often the part runs. */
class ProgramPieces {
  readonly pieces: Piece[] = [];
  parts = 0;

  text(...pieces: Piece[]): void {
    this.pieces.push(...pieces);
  }

  part(before: string, after: string): void {
    const n = this.parts++;
    const code = (text: string): Piece => (/[\w+<]/.test(text) ? [text, n] : [text]);
    this.text(code(before), BREAK, [`c(${n})`, n], BREAK, code(after));
  }

  block(content: () => void): void {
    this.text(["{ "], BREAK);
    content();
    this.text(BREAK, ["} "], BREAK);
  }

  leaf(kind: string): void {
    if (kind === "assign") return this.part("s = ", "+ 1; ");
    this.part("if (", "< 2) ");
    this.text(BREAK);
    if (kind === "return") this.part("return ", "+ 1; ");
    else this.text([`${kind}; `, this.parts - 1, "inexact"]);
  }

  compound(kind: string, first: () => void, second: () => void): void {
    if (kind.startsWith("for")) {
      const [init, update] = [/init|all/.test(kind), /update|all/.test(kind)];
      if (init) this.part("for (i = ", "; ");
      else this.text(["for (; "]);
      this.text(BREAK);
      this.part("", "< 2; ");
      this.text(BREAK);
      if (update) this.part("s = ", "+ 2");
      this.text([") "]);
      this.block(first);
    } else if (kind === "do") {
      this.text(["do "]);
      this.block(first);
      this.text(["while ("]);
      this.part("", "< 2); ");
    } else if (kind === "each") {
      this.text([`for (int x${this.parts} : `, this.parts, "inexact"]);
      this.part("new int[]{", ", 1}) ");
      this.block(first);
    } else if (kind === "switch" || kind === "arrow") {
      const wrap = (content: () => void): void => (kind === "arrow" ? this.block(content) : content());
      const colon = kind === "arrow" ? " -> " : ": ";
      this.part("switch (", ") { ");
      this.text(BREAK, [`case 1${colon}`], BREAK);
      wrap(first);
      this.text(BREAK, [`default${colon}`], BREAK);
      wrap(second);
      this.text(BREAK, ["} "], BREAK);
    } else if (kind === "finally") {
      this.text(["try "]);
      this.block(first);
      this.text(["finally "]);
      this.block(second);
    } else {
      if (kind !== "block") this.part(kind === "while" ? "while (" : "if (", "< 2) ");
      this.block(first);
      if (kind === "if-else") {
        this.text(["else "]);
        this.block(second);
      }
    }
  }
}

/** Kinds inside each other, once with every single line break and otherwise with typical patterns. */
function* programs(): Generator<{ readonly name: string; readonly program: ProgramPieces; readonly breaks: boolean[][] }> {
  const patterns = (n: number): boolean[][] =>
    [() => true, (i: number) => i % 2 === 0, (i: number) => i % 3 === 0].map((f) => Array.from({ length: n }, (_, i) => f(i)));
  for (const outer of KINDS) {
    const leaves = ["assign", "return", ...(LOOPS.includes(outer) ? ["break", "continue"] : [])];
    for (const inner of [...leaves, ...KINDS]) {
      const program = new ProgramPieces();
      const last = (): void => program.leaf("assign");
      program.compound(
        outer,
        leaves.includes(inner)
          ? () => program.leaf(inner)
          : () => program.compound(inner, () => program.leaf(leaves[KINDS.indexOf(inner) % leaves.length]!), last),
        last,
      );
      program.text(BREAK);
      program.leaf("assign");
      const n = program.pieces.filter((p) => p === BREAK).length;
      const single = Array.from({ length: n }, (_, k) => Array.from({ length: n }, (_, i) => i === k));
      yield { name: `${outer}/${inner}`, program, breaks: [...patterns(n), ...(inner === "assign" ? single : [])] };
    }
  }
}

it("every line is reached exactly when its code runs, however a statement is broken into lines", () => {
  const lines = `public class Main {
  static int s = 0, i = 0;
  static int[] C = new int[20];
  static int c(int part) { C[part]++; return C[part] % 3; }
  static void p() { String t = ""; for (int k = 0; k < 20; k++) { t = t + C[k] + " "; C[k] = 0; } System.out.println(t); }`.split("\n");
  const checks: { readonly method: number; readonly line: number; readonly exact: Set<number>; readonly inexact: Set<number>; readonly name: string }[] = [];
  let methods = 0;
  for (const { name, program, breaks } of programs()) {
    for (const places of breaks) {
      lines.push(`static int m${methods}() {`, "");
      let place = 0;
      let exact = new Set<number>();
      let inexact = new Set<number>();
      const check = (): void => void checks.push({ method: methods, line: lines.length, exact, inexact, name });
      for (const piece of program.pieces) {
        if (piece !== BREAK) {
          const [text, part, kind] = piece;
          lines[lines.length - 1] += text;
          if (part !== undefined) (kind === "inexact" ? inexact : exact).add(part);
        } else if (places[place++]) {
          check();
          lines.push("");
          exact = new Set();
          inexact = new Set();
        }
      }
      check();
      lines.push("return s;", "}");
      methods += 1;
    }
  }
  const calls = Array.from({ length: methods }, (_, m) => `m${m}(); p();`);
  for (let b = 0; b * 100 < methods; b += 1) lines.push(`static void b${b}() {`, ...calls.slice(b * 100, b * 100 + 100), "}");
  lines.push("public static void main(String[] args) {", ...Array.from({ length: Math.ceil(methods / 100) }, (_, b) => `b${b}();`), "}", "}");

  const { session, diagnostics } = startJavaDebugSession({ source: lines.join("\n"), uri: "ws:///Main.java" });
  expect(diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  const { vm, lines: tracker, runtime } = session!;
  const arrivals = new Uint32Array(lines.length + 1);
  while (!vm.isHalted) {
    vm.stepForward();
    tracker.update();
    for (const { line } of tracker.entered) arrivals[line]! += 1;
  }
  const counts = runtime!.getStdout().trimEnd().split("\n").map((l) => l.trim().split(" ").map(Number));
  expect(counts.length).toBe(methods);

  // Parts that share a line may count as one arrival, but no part is missed.
  const wrong = checks.flatMap(({ method, line, exact, inexact, name }) => {
    const runs = [...exact].map((part) => counts[method]![part]!);
    const min = Math.max(0, ...runs);
    const isOpen = [...inexact].some((part) => counts[method]![part]! > 0);
    const max = isOpen ? Infinity : runs.reduce((a, b) => a + b, 0);
    const found = arrivals[line]!;
    const isRight = exact.size + inexact.size === 0 || (min <= found && found <= max);
    return isRight ? [] : [`${name}, line "${lines[line - 1]}": ${found} instead of ${min}..${max}`];
  });
  expect(wrong).toEqual([]);
  expect(checks.length).toBeGreaterThan(3000);
});
