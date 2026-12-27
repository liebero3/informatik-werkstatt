import { describe, expect, it } from "vitest";
import { startJavaDebugSession, stepJavaDebugForward } from "./java-debugger.js";

/*
 * Small programs in which statements are nested and broken into lines at many places. Each program
 * is run twice: by the debugger and by `Program.run`, which only knows the order in which Java
 * evaluates the parts. From that order `follow` tells every stop and every breakpoint hit.
 */

const LOOPS = ["while", "do", "for", "for-init", "for-update", "for-all", "for-ever", "each", "each-list"];
const KINDS = [...LOOPS, "if", "if-else", "switch", "arrow", "finally", "catch", "block"];
const LEAVES = ["assign", "empty", "call", "return", "break", "continue", "throw"];

/** Two elements for `each` and `each-list`. */
const ITERABLES =
  "static int[] a() { return new int[]{1, 2}; } static java.util.ArrayList<Integer> a1() { java.util.ArrayList<Integer> l = new java.util.ArrayList<>(); l.add(1); l.add(2); return l; }";

/** In a trace: the `return` ends the method now, after a `finally` block. */
const RESUMED = -1;
/** Place where a line may break. */
const BREAK = null;
/** Text and, if it does something at run time, the number of the part it belongs to. */
type Piece = readonly [text: string, part?: number] | typeof BREAK;
type Completion = "return" | "break" | "continue" | "throw" | undefined;
type Run = () => Completion;

class Program {
  readonly pieces: Piece[] = [];
  /** Parts in the order in which they run. */
  readonly trace: number[] = [];
  /** Part of a loop update and the condition behind it, if there is one. */
  readonly updates = new Map<number, number | undefined>();
  /** Parts that start another pass of a for each, on the line of its head. */
  readonly heads = new Map<number, number>();
  /** The `return` that goes on after a `finally` block, and its part. */
  returnPart = 0;
  isReturnResumed = false;
  private readonly counts: number[] = [];
  private parts = 0;

  constructor(
    private readonly operand: (part: number) => string,
    /** Text at the start of every block. */
    private readonly guard = "",
  ) {}

  text(...pieces: Piece[]): void {
    this.pieces.push(...pieces);
  }

  /** `c` in the Java program. */
  private value(part: number): number {
    this.trace.push(part);
    return (this.counts[part] = (this.counts[part] ?? 0) + 1) % 3;
  }

  private part(before: string, after: string): number {
    const n = this.parts++;
    const code = (text: string): Piece => (/[\w+<]/.test(text) ? [text, n] : [text]);
    this.text(code(before), BREAK, [this.operand(n), n], BREAK, code(after));
    return n;
  }

  private plain(text: string): number {
    const n = this.parts++;
    this.text([text, n]);
    return n;
  }

  private block(content: () => Run): Run {
    this.text([`{ ${this.guard}`], BREAK);
    const run = content();
    this.text(BREAK, ["} "], BREAK);
    return run;
  }

  leaf(kind: string): Run {
    if (kind === "empty") return () => undefined;
    if (kind === "assign" || kind === "return") {
      const n = this.part(kind === "assign" ? "s = " : "return ", "+ 1; ");
      return () => {
        this.value(n);
        if (kind === "assign") return undefined;
        this.returnPart = n;
        this.isReturnResumed = false;
        return "return";
      };
    }
    if (kind === "call") {
      const n = this.plain("e(); ");
      return () => void this.trace.push(n);
    }
    const condition = this.part("if (", "< 2) ");
    this.text(BREAK);
    const n = this.plain(kind === "throw" ? "throw r; " : `${kind}; `);
    return () => (this.value(condition) < 2 ? (this.trace.push(n), kind as Completion) : undefined);
  }

  private loop(body: Run, condition?: number, update?: number): Completion {
    for (;;) {
      if (condition !== undefined && this.value(condition) >= 2) return undefined;
      const end = body();
      if (end === "return" || end === "throw") return end;
      if (end === "break") return undefined;
      if (update !== undefined) this.value(update);
    }
  }

  compound(kind: string, first: () => Run, second: () => Run): Run {
    if (kind === "for-ever") {
      this.text(["for (;;) "]);
      const body = this.block(() => {
        const runFirst = first();
        this.text(BREAK);
        const runBreak = this.leaf("break");
        return () => runFirst() ?? runBreak();
      });
      return () => this.loop(body);
    }
    if (kind.startsWith("for")) {
      const init = /init|all/.test(kind) ? this.part("for (i = ", "; ") : undefined;
      if (init === undefined) this.text(["for (; "]);
      this.text(BREAK);
      const condition = this.part("", "< 2; ");
      this.text(BREAK);
      const update = /update|all/.test(kind) ? this.part("s = ", "+ 2") : undefined;
      if (update !== undefined) this.updates.set(update, condition);
      this.text([") "]);
      const body = this.block(first);
      return () => {
        if (init !== undefined) this.value(init);
        return this.loop(body, condition, update);
      };
    }
    if (kind === "do") {
      this.text(["do "]);
      const body = this.block(first);
      this.text(["while ("]);
      const condition = this.part("", "< 2); ");
      return () => {
        do {
          const end = body();
          if (end === "return" || end === "throw") return end;
          if (end === "break") break;
        } while (this.value(condition) < 2);
        return undefined;
      };
    }
    if (kind === "each" || kind === "each-list") {
      const array = this.parts++;
      const head = this.parts++;
      this.heads.set(head, array);
      this.text([`for (int x${array} : `, array], BREAK, [kind === "each" ? "a()" : "a1()", array], BREAK, [") "]);
      const body = this.block(first);
      return () => {
        this.trace.push(array);
        for (let element = 0; element < 2; element += 1) {
          const end = body();
          if (end === "return" || end === "throw") return end;
          if (end === "break") return undefined;
          this.trace.push(head);
        }
        return undefined;
      };
    }
    if (kind === "switch" || kind === "arrow") {
      const [colon, wrap] =
        kind === "arrow" ? [" -> ", (content: () => Run) => this.block(content)] : [": ", (content: () => Run) => content()];
      const n = this.part("switch (", ") { ");
      this.text(BREAK, [`case 1${colon}`], BREAK);
      const runFirst = wrap(first);
      this.text(BREAK, [`default${colon}`], BREAK);
      const runSecond = wrap(second);
      this.text(BREAK, ["} "], BREAK);
      return () => {
        let end: Completion;
        if (this.value(n) !== 1) end = runSecond();
        else end = runFirst() ?? (kind === "switch" ? runSecond() : undefined);
        return end === "break" ? undefined : end;
      };
    }
    if (kind === "finally" || kind === "catch") {
      this.text(["try "]);
      const runTry = this.block(first);
      const catchPart = kind === "catch" ? this.plain("catch (RuntimeException e) ") : null;
      const runCatch = catchPart !== null ? this.block(second) : null;
      this.text(["finally { "], BREAK);
      const runFinally = second();
      this.text(BREAK);
      const brace = this.plain("} ");
      this.text(BREAK);
      return () => {
        let end = runTry();
        if (end === "throw" && catchPart !== null) {
          this.trace.push(catchPart);
          end = runCatch!();
        }
        runFinally();
        // A jump goes on without a stop on the brace.
        if (end === undefined || end === "throw") this.trace.push(brace);
        if (end === "return") this.isReturnResumed = true;
        return end;
      };
    }
    if (kind === "block") return this.block(first);
    const condition = this.part(kind === "while" ? "while (" : "if (", "< 2) ");
    const runFirst = this.block(first);
    if (kind === "while") return () => this.loop(runFirst, condition);
    if (kind === "if") return () => (this.value(condition) < 2 ? runFirst() : undefined);
    this.text(["else "]);
    const runSecond = this.block(second);
    return () => (this.value(condition) < 2 ? runFirst() : runSecond());
  }
}

/** All kinds inside `outer`, some with every single line break and all with typical patterns. */
function programs(outer: string, operand = "", guard = ""): { readonly program: Program; readonly breaks: boolean[][] }[] {
  const leaves = LEAVES.filter((l) => (l !== "break" && l !== "continue") || LOOPS.includes(outer));
  return [...leaves, ...KINDS].map((inner, i) => {
    const program = new Program((part) => operand || ((part + i) % 2 === 0 ? `k${part}()` : `new K${part}().v`), guard);
    const last = (): Run => program.leaf("assign");
    const innermost = inner === "catch" ? "throw" : leaves[i % leaves.length]!;
    const run = program.compound(
      outer,
      leaves.includes(inner)
        ? () => program.leaf(inner)
        : () => program.compound(inner, () => program.leaf(innermost), last),
      last,
    );
    program.text(BREAK);
    const runLast = program.leaf("assign");
    const end = run();
    if (end === undefined) runLast();
    if (end === "return" && program.isReturnResumed) program.trace.push(RESUMED);
    const n = program.pieces.filter((p) => p === BREAK).length;
    const layout = (f: (i: number) => boolean): boolean[] => Array.from({ length: n }, (_, k) => f(k));
    const patterns = [layout(() => false), layout(() => true), layout((k) => k % 2 === 0), layout((k) => k % 3 === 0)];
    const isShort = ["assign", "empty", "call"].includes(inner);
    return { program, breaks: [...patterns, ...(isShort ? layout(() => true).map((_, b) => layout((k) => k === b)) : [])] };
  });
}

interface PartPiece {
  readonly line: number;
  /** Whether the piece calls something and the statement then goes on with the result. */
  readonly call: "value" | "void" | null;
}

/**
 * What the debugger has to do: `hits` with breakpoints on every line and its `stops`, with `<` for
 * a return to a line that has work left. `partPieces` has the pieces of each part in their order.
 */
function follow(program: Program, partPieces: readonly (readonly PartPiece[])[]): { readonly hits: number[]; readonly stops: string[] } {
  const { trace, updates, heads } = program;
  const hits: number[] = [];
  const stops: string[] = [];
  let line = 0;
  let stopLine = 0;
  /** Line of a call after which its statement has nothing left to do. */
  let finishedCallLine: number | null = null;
  /** Pieces that ran since the program got to `line`. */
  let ran = new Set<PartPiece>();
  let before = -1;
  for (const part of trace) {
    if (part === RESUMED) {
      // Stepping gets back to the line, but it has been reached before.
      const returnLine = partPieces[program.returnPart]![0]!.line;
      if (returnLine !== stopLine || finishedCallLine !== null) stops.push(`${returnLine}${returnLine === finishedCallLine ? "<" : ""}`);
      break;
    }
    const head = heads.get(part);
    const pieces = head === undefined ? partPieces[part]! : [{ line: partPieces[head]![0]!.line, call: null }];
    const isPass = head !== undefined || updates.has(part);
    pieces.forEach((piece, i) => {
      const isStart = i === 0;
      // A condition starting on the same line as the update before it belongs to the same pass.
      if (isStart && updates.has(before) && partPieces[before]![0]!.line === piece.line) {
        line = piece.line;
        ran = new Set();
      }
      const isNew = piece.line !== line || ran.has(piece) || (isStart && isPass);
      if (isNew) {
        hits.push(piece.line);
        line = piece.line;
        ran = new Set();
      }
      ran.add(piece);
      if (isStart) {
        if (isNew || piece.line !== stopLine || finishedCallLine !== null) {
          stops.push(`${piece.line}${piece.line === finishedCallLine && !isNew ? "<" : ""}`);
          stopLine = piece.line;
        }
        finishedCallLine = null;
      }
      if (piece.call === "void") {
        finishedCallLine = piece.line;
      } else if (piece.call === "value") {
        stopLine = piece.line;
        stops.push(`${stopLine}<`);
      }
    });
    before = part;
  }
  return { hits, stops };
}

describe("stops and breakpoint hits follow the order in which Java runs the parts of a program", () => {
  it.each(KINDS)("%s", (outer) => {
    // Every part `n` calls `k<n>()` or creates a `K<n>`.
    const lines = [
      "public class Main { static int s = 0, i = 0; static int[] counts = new int[20];",
      "static int c(int part) { counts[part]++; return counts[part] % 3; }",
      `static void reset() { ${Array.from({ length: 20 }, (_, n) => `counts[${n}] = 0;`).join(" ")} }`,
      "static void e() { } static RuntimeException r = new RuntimeException();",
      ITERABLES,
      ...Array.from({ length: 20 }, (_, n) => `static int k${n}() { return c(${n}); } static class K${n} { int v = Main.c(${n}); }`),
    ];
    const methods: { readonly text: string; readonly hits: number[]; readonly stops: string[] }[] = [];
    const methodOfLine = new Map<number, number>();
    const wrongCodeLines: string[] = [];
    const codeLines = new Set<number>();
    for (const { program, breaks } of programs(outer)) {
      for (const places of breaks) {
        const partPieces: PartPiece[][] = [];
        lines.push(`static int m${methods.length}() { reset();`, "");
        const from = lines.length;
        let place = 0;
        for (const piece of program.pieces) {
          if (piece !== BREAK) {
            const [text, part] = piece;
            lines[lines.length - 1] += text;
            if (part === undefined) continue;
            const call = text === "e(); " ? "void" : /^([ka]\d*\(|new K)/.test(text) ? "value" : null;
            (partPieces[part] ??= []).push({ line: lines.length, call });
            codeLines.add(lines.length);
          } else if (places[place++]) {
            lines.push("");
          }
        }
        for (let line = from; line <= lines.length; line += 1) methodOfLine.set(line, methods.length);
        methods.push({ text: lines.slice(from - 1).map((l, i) => `${from + i} ${l}`).join("\n"), ...follow(program, partPieces) });
        lines.push("return s; }");
      }
    }
    for (let m = 0; m < methods.length; m += 1) {
      if (m % 100 === 0) lines.push(`${m > 0 ? "} " : ""}static void b${m / 100}() {`);
      lines.push(`try { m${m}(); } catch (RuntimeException e) { }`);
    }
    lines.push("}", "public static void main(String[] args) {", ...methods.flatMap((_, m) => (m % 100 === 0 ? [`b${m / 100}();`] : [])), "} }");

    const { session, diagnostics } = startJavaDebugSession({ source: lines.join("\n"), uri: "ws:///Main.java" });
    expect(diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const found = methods.map((): { hits: number[]; stops: string[] } => ({ hits: [], stops: [] }));
    let previous = session!.steps[0]!;
    for (let step = previous; ; step = stepJavaDebugForward(session!)) {
      // The lines that a step passes are complete once the next one is there.
      if (step !== previous) previous = session!.steps.at(-2)!;
      if (step !== previous || step.halted) {
        for (const { line } of previous.enteredLines) found[methodOfLine.get(line) ?? -1]?.hits.push(line);
      }
      if (step.halted) break;
      found[methodOfLine.get(step.line!) ?? -1]?.stops.push(`${step.line}${step.returnedFrom !== null ? "<" : ""}`);
      previous = step;
    }
    const wrong = methods.flatMap(({ text, hits, stops }, m) => {
      const result = found[m]!;
      return [
        ...(result.stops.join() === stops.join() ? [] : [`${text}\nstops ${result.stops.join(" ")} instead of ${stops.join(" ")}`]),
        ...(result.hits.join() === hits.join() ? [] : [`${text}\nhits ${result.hits.join(" ")} instead of ${hits.join(" ")}`]),
      ];
    });
    for (const line of methodOfLine.keys()) {
      if (session!.codeLines.get("ws:///Main.java")!.has(line) !== codeLines.has(line)) wrongCodeLines.push(`${line} ${lines[line - 1]}`);
    }
    expect(wrong.slice(0, 5)).toEqual([]);
    expect(wrong.length).toBe(0);
    expect(wrongCodeLines).toEqual([]);
    expect(methods.length).toBeGreaterThan(50);
  }, 30_000);
});

it("stepping stops equally often, whether an operand on its own line takes one instruction or several", () => {
  const stops = (operand: string): string[] => {
    const lines = ["public class Main { static void e() { } static RuntimeException r = new RuntimeException();", ITERABLES];
    let methods = 0;
    // The guard ends loops that would run forever.
    for (const { program, breaks } of KINDS.flatMap((outer) => programs(outer, operand, "if (n++ > 3) return 0; "))) {
      let place = 0;
      const text = program.pieces.map((p) => (p === BREAK ? (breaks[1]![place++] ? "\n" : "") : p[0])).join("");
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
