import { expect, it } from "vitest";
import { startJavaDebugSession, stepJavaDebugForward } from "./java-debugger.js";

const LOOPS = ["while", "do", "for", "for-init", "for-update", "for-all", "each", "each-list"];
/** For the loops over a list with two elements: `L[0 * n].list` runs no other code than `n`. */
const LISTS = "static class Lists { java.util.ArrayList<Integer> list = new java.util.ArrayList<>(); Lists() { list.add(1); list.add(1); } } static Lists[] L = {new Lists()};";
const KINDS = ["while", "do", "for", "for-init", "for-update", "for-all", "each", "if", "if-else", "switch", "arrow", "finally", "catch", "block", "each-list"];

/** Place where a line may break. */
const BREAK = null;
/**
 * Text and, if it is code, the number of the part it belongs to. It runs as often as the part, or
 * with `atMost` between never and that many times as often.
 */
type Piece = readonly [text: string, part?: number, atMost?: number] | typeof BREAK;

/** Collects a program. Every part of it evaluates `operand(part)`, every block starts with `guard`. */
class ProgramPieces {
  readonly pieces: Piece[] = [];
  parts = 0;

  constructor(
    readonly operand: (part: number) => string,
    readonly guard: string,
  ) {}

  text(...pieces: Piece[]): void {
    this.pieces.push(...pieces);
  }

  part(before: string, after: string): void {
    const n = this.parts++;
    const code = (text: string): Piece => (/[\w+<]/.test(text) ? [text, n] : [text]);
    this.text(code(before), BREAK, [this.operand(n), n], BREAK, code(after));
  }

  block(content: () => void): void {
    this.text([`{ ${this.guard}`], BREAK);
    content();
    this.text(BREAK, ["} "], BREAK);
  }

  leaf(kind: string): void {
    if (kind === "empty") return;
    if (kind === "assign") return this.part("s = ", "+ 1; ");
    this.part("if (", "< 2) ");
    this.text(BREAK);
    if (kind === "return") this.part("return ", "+ 1; ");
    else if (kind === "throw") this.part("throw new RuntimeException(\"\" + ", "); ");
    else this.text([`${kind}; `, this.parts - 1, 1]);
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
    } else if (kind === "each" || kind === "each-list") {
      // Two elements: once to begin, once for the second element and once to find the end.
      this.text([`for (int x${this.parts} : `, this.parts, 3], BREAK);
      if (kind === "each") this.part("new int[]{", ", 1}) ");
      else this.part("L[0 * ", "].list) ");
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
    } else if (kind === "finally" || kind === "catch") {
      this.text(["try "]);
      this.block(first);
      if (kind === "catch") {
        this.text(["catch (RuntimeException e) "]);
        this.block(second);
      }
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
function* programs(operand: (part: number, program: number) => string, guard = ""): Generator<{ readonly name: string; readonly program: ProgramPieces; readonly breaks: boolean[][] }> {
  const patterns = (n: number): boolean[][] =>
    [() => true, (i: number) => i % 2 === 0, (i: number) => i % 3 === 0].map((f) => Array.from({ length: n }, (_, i) => f(i)));
  let index = 0;
  for (const outer of KINDS) {
    const leaves = ["assign", "empty", "return", "throw", ...(LOOPS.includes(outer) ? ["break", "continue"] : [])];
    for (const inner of [...leaves, ...KINDS]) {
      const i = index++;
      const program = new ProgramPieces((part) => operand(part, i), guard);
      const last = (): void => program.leaf("assign");
      const innermost = inner === "catch" ? "throw" : leaves[KINDS.indexOf(inner) % leaves.length]!;
      program.compound(
        outer,
        leaves.includes(inner)
          ? () => program.leaf(inner)
          : () => program.compound(inner, () => program.leaf(innermost), last),
        last,
      );
      program.text(BREAK);
      program.leaf("assign");
      const n = program.pieces.filter((p) => p === BREAK).length;
      const single = Array.from({ length: n }, (_, k) => Array.from({ length: n }, (_, i) => i === k));
      yield { name: `${outer}/${inner}`, program, breaks: [...patterns(n), ...(inner === "assign" || inner === "empty" ? single : [])] };
    }
  }
}

it("every line is reached exactly when its code runs, however a statement is broken into lines", () => {
  // Every part `n` counts its runs by calling `k<n>()` or creating a `K<n>`, both in line `n + 1`.
  const operand = (part: number, program: number): string => ((part + program) % 2 === 0 ? `k${part}()` : `new K${part}().v`);
  const lines = `${Array.from({ length: 20 }, (_, n) => `${n === 0 ? "public class Main { " : ""}static int k${n}() { return c(${n}); } static class K${n} { int v = Main.c(${n}); }\n`).join("")}  static int s = 0, i = 0; ${LISTS}
  static int[] C = new int[20];
  static int c(int part) { C[part]++; return C[part] % 3; }
  static void p() { String t = ""; for (int k = 0; k < 20; k++) { t = t + C[k] + " "; C[k] = 0; } System.out.println(t); }`.split("\n");
  const helperLines = lines.length;
  const checks: { readonly method: number; readonly line: number; readonly code: [part: number, atMost: number | undefined][]; readonly name: string }[] = [];
  /** Per method the line on which each part is counted. */
  const callLines: number[][] = [];
  let methods = 0;
  for (const { name, program, breaks } of programs(operand)) {
    for (const places of breaks) {
      lines.push(`static int m${methods}() {`, "");
      let place = 0;
      let code: [part: number, atMost: number | undefined][] = [];
      callLines.push([]);
      const check = (): void => void checks.push({ method: methods, line: lines.length, code, name });
      for (const piece of program.pieces) {
        if (piece !== BREAK) {
          const [text, part, atMost] = piece;
          lines[lines.length - 1] += text;
          if (part !== undefined && /^(k|new K)\d/.test(text)) callLines[methods]![part] = lines.length;
          if (part !== undefined && !code.some(([p, most]) => p === part && most === atMost)) code.push([part, atMost]);
        } else if (places[place++]) {
          check();
          lines.push("");
          code = [];
        }
      }
      check();
      lines.push("return s;", "}");
      methods += 1;
    }
  }
  const methodCalledIn = new Map<number, number>();
  for (let m = 0; m < methods; m += 1) {
    if (m % 100 === 0) lines.push(`${m > 0 ? "} " : ""}static void b${m / 100}() {`);
    lines.push(`try { m${m}(); } catch (RuntimeException e) { } p();`);
    methodCalledIn.set(lines.length, m);
  }
  lines.push("}");
  lines.push("public static void main(String[] args) {", ...Array.from({ length: Math.ceil(methods / 100) }, (_, b) => `b${b}();`), "}", "}");

  const { session, diagnostics } = startJavaDebugSession({ source: lines.join("\n"), uri: "ws:///Main.java" });
  expect(diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  const { vm, lines: tracker, runtime } = session!;
  const arrivals = new Uint32Array(lines.length + 1);
  const lateArrivals: string[] = [];
  let method = 0;
  let current = 0;
  while (!vm.isHalted) {
    vm.stepForward();
    tracker.update();
    for (const { line } of tracker.entered) {
      arrivals[line]! += 1;
      method = methodCalledIn.get(line) ?? method;
      if (line > helperLines) current = line;
      // A part is about to be counted: its line must have been reached before that.
      const callLine = callLines[method]![line - 1];
      if (line <= 20 && current !== callLine) lateArrivals.push(`line ${callLine}: ${lines[callLine! - 1]}`);
    }
  }
  expect(lateArrivals).toEqual([]);
  const counts = runtime!.getStdout().trimEnd().split("\n").map((l) => l.trim().split(" ").map(Number));
  expect(counts.length).toBe(methods);

  // Parts that share a line may count as one arrival, but no part is missed.
  const wrong = checks.flatMap(({ method, line, code, name }) => {
    const runs = (part: number): number => counts[method]![part]!;
    const min = Math.max(0, ...code.map(([part, atMost]) => (atMost === undefined ? runs(part) : 0)));
    const most = new Map<number, number>();
    for (const [part, atMost = 1] of code) most.set(part, Math.max(runs(part) * atMost, most.get(part) ?? 0));
    const max = [...most.values()].reduce((a, b) => a + b, 0);
    const found = arrivals[line]!;
    return code.length === 0 || (min <= found && found <= max) ? [] : [`${name}, line "${lines[line - 1]}": ${found} instead of ${min}..${max}`];
  });
  expect(wrong).toEqual([]);
  expect(checks.length).toBeGreaterThan(3000);
}, 30_000);

it("stepping stops equally often, whether an operand on its own line takes one instruction or several", () => {
  const stops = (operand: string): string[] => {
    const lines = [`public class Main { ${LISTS}`];
    let methods = 0;
    // The guard ends loops that would run forever.
    for (const { program, breaks } of programs(() => operand, "if (n++ > 3) return 0; ")) {
      let place = 0;
      const text = program.pieces.map((p) => (p === BREAK ? (breaks[0]![place++] ? "\n" : "") : p[0])).join("");
      lines.push(`static int m${methods++}() { int s = 0, i = 0, n = 0;`, ...text.split("\n"), "return s; }");
    }
    lines.push("public static void main(String[] args) {", ...Array.from({ length: methods }, (_, m) => `try { m${m}(); } catch (RuntimeException e) { }`), "} }");
    const { session, diagnostics } = startJavaDebugSession({ source: lines.join("\n"), uri: "ws:///Main.java" });
    expect(diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const found: string[] = [];
    for (;;) {
      const step = stepJavaDebugForward(session!);
      if (step.halted) return found;
      found.push(`${step.line}: ${lines[step.line! - 1]}`);
    }
  };
  const found = stops("s");
  expect(found.length).toBeGreaterThan(1000);
  expect(found).toEqual(stops("s * 1").map((l) => l.replaceAll("s * 1", "s")));
}, 30_000);

it("stepping stops on every pass of a loop, however its head is broken into lines", () => {
  // Every part `n` runs the method in line `n + 1`.
  const lines = Array.from({ length: 20 }, (_, n) => `${n === 0 ? `public class Main { ${LISTS} static int s, i, c; ` : ""}static int k${n}() { return c++ / 3; }`);
  const names: string[] = [];
  const bodies = [...programs((part) => `k${part}()`)].filter(({ name }) => /\/(assign|empty)$/.test(name));
  for (const { name, program, breaks } of bodies) {
    for (const places of breaks) {
      let place = 0;
      const text = program.pieces.map((p) => (p === BREAK ? (places[place++] ? "\n" : "") : p[0])).join("");
      lines.push(`static int m${names.length}() { c = 0;`, ...text.split("\n"), "return s; }");
      names.push(`${name}: ${text}`);
    }
  }
  lines.push("public static void main(String[] args) {", ...names.map((_, m) => `m${m}();`), "} }");
  const { session, diagnostics } = startJavaDebugSession({ source: lines.join("\n"), uri: "ws:///Main.java" });
  expect(diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  const wrong = new Set<string>();
  /** Parts that ran since the debugger last stopped in front of a statement or pass. */
  let ran = new Set<number>();
  let method = -1;
  for (let step = session!.steps[0]!; !step.halted; step = stepJavaDebugForward(session!)) {
    if (step.line! > 20) {
      if (step.returnedFrom === null) ran = new Set();
      if (lines[step.line! - 1]!.startsWith("static int m")) method += 1;
    } else if (ran.has(step.line!)) {
      wrong.add(names[method]!);
    } else {
      ran.add(step.line!);
    }
  }
  expect(method).toBe(names.length - 1);
  expect([...wrong]).toEqual([]);
}, 30_000);
