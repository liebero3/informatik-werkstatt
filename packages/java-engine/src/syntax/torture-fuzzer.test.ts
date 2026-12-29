import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { anonymizeCstSource } from "./anonymize.js";
import { reconstructText } from "./cst.js";
import { MAX_NESTING, parseJava } from "./parser.js";

/** Deterministic xorshift32 PRNG for reproducible fuzzing. */
function makePrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x1_0000_0000;
  };
}

const MAX_ATTEMPTS = 5;
const BOMB_LIMIT_MS = 60;
const CASE_LIMIT_MS = 20;

/**
 * Parses `source` and returns the result with its parse time. A slow run is repeated and the
 * fastest attempt counts: GC pauses and busy CI cores only hit single attempts, while parser
 * backtracking on the same input is slow every time.
 */
function timedParse(
  source: string,
  limitMs: number,
  options?: Parameters<typeof parseJava>[1],
): { readonly res: ReturnType<typeof parseJava>; readonly ms: number } {
  let best = Number.POSITIVE_INFINITY;
  for (let attempt = 1; ; attempt++) {
    const start = performance.now();
    const res = parseJava(source, options);
    best = Math.min(best, performance.now() - start);
    if (best < limitMs || attempt === MAX_ATTEMPTS) {
      return { res, ms: best };
    }
  }
}

describe("Java 21 Parser Torture Fuzzer & Backtracking-Bomb Gate", () => {
  it(`survives pathological backtracking & nesting bombs in < ${BOMB_LIMIT_MS} ms each with lossless round-trip`, () => {
    const bombs: readonly { name: string; source: string }[] = [
      {
        name: "200-deep generic angle-bracket bomb",
        source: `class B { void f() { boolean x = ${Array.from({ length: 200 }, (_, i) => `a${i}`).join(" < ")}; } }`,
      },
      {
        name: "200-deep nested parentheses",
        source: `class B { void f() { int x = ${"(".repeat(200)}1${")".repeat(200)}; } }`,
      },
      {
        name: "200-deep nested braces",
        source: `class B { void f() ${"{".repeat(200)} int x = 1; ${"}".repeat(200)} }`,
      },
      {
        name: "200-deep cast/paren chain",
        source: `class B { void f() { Object x = ${Array.from({ length: 200 }, (_, i) => `(a${i})`).join("")}y; } }`,
      },
      {
        name: "250-deep unclosed generics",
        source: `class B { ${"List<".repeat(250)}String x; }`,
      },
    ];

    for (const bomb of bombs) {
      const { res, ms: elapsed } = timedParse(bomb.source, BOMB_LIMIT_MS, {
        uri: `ws:///${bomb.name}.java`,
      });

      expect(reconstructText(res.root)).toBe(bomb.source);
      expect(elapsed, `${bomb.name} took ${elapsed.toFixed(2)} ms`).toBeLessThan(BOMB_LIMIT_MS);
    }

    // Verify MAX_NESTING constant is strictly 128 and triggers J120 on 200-deep braces
    expect(MAX_NESTING).toBe(128);
    const deepBraces = `class D { void f() ${"{".repeat(200)} ${"}".repeat(200)} }`;
    const deepRes = parseJava(deepBraces);
    expect(reconstructText(deepRes.root)).toBe(deepBraces);
    expect(deepRes.diagnostics.some((d) => d.code === "J120")).toBe(true);
  });

  // Below 400 ms here. A lookahead up to the end of the file for every line takes about 3 s.
  const LOOKAHEAD_LIMIT_MS = 1_500;
  it.each(["a[0 = 1\n", "int a(int x\n", "default\n", "@A(\n", "l.f(y -> { g(y) );\n"])(
    "looks ahead over many lines like %j in linear time",
    (line) => {
      const source = `class B { void f(int[] a) {\n${line.repeat(5_000)}} }`;
      const { res, ms } = timedParse(source, LOOKAHEAD_LIMIT_MS);
      expect(reconstructText(res.root)).toBe(source);
      expect(ms).toBeLessThan(LOOKAHEAD_LIMIT_MS);
    },
    // Leaves time for all attempts on a busy machine
    4 * MAX_ATTEMPTS * LOOKAHEAD_LIMIT_MS,
  );

  // Up to 300 ms here. If every line looks at the whole file, it takes seconds.
  it.each(["a[b]\n", "a < b\n", "a<b,\n", "a[b] ", 'String s = "a;\n', "char c = 'ab'; String s = \"a;\n"])(
    "copes with a damaged file full of %j in linear time",
    (line) => {
      const source = `class B { void f(int[] a) {\n${line.repeat(20_000)}} }`;
      const { res, ms } = timedParse(source, LOOKAHEAD_LIMIT_MS);
      expect(reconstructText(res.root)).toBe(source);
      expect(ms).toBeLessThan(LOOKAHEAD_LIMIT_MS);
    },
    12 * MAX_ATTEMPTS * LOOKAHEAD_LIMIT_MS,
  );

  // Up to 300 ms here. If every `,` looks for the ends of the brackets around it, it takes seconds.
  it.each([
    ["an expression that is no statement", (n: number) => `l.forEach(y -> { x + 1${", x".repeat(n)}; });`],
    ["a lambda block", (n: number) => `l.forEach(y -> { ${"x = 1; ,\n".repeat(n)}});`],
    ["an anonymous class", (n: number) => `l.add(new R() { ${"int x = 1; ,\n".repeat(n)}});`],
    ["the arguments of a call", (n: number) => `g(${"y -> { , }, ".repeat(n)}1);`],
  ])("copes with thousands of commas in %s if a } is missing elsewhere", (_, statement) => {
    const source = `class B {\n  void f() { ${statement(20_000)} }\n  void g() { if (x) { h(); }\n}`;
    const { res, ms } = timedParse(source, LOOKAHEAD_LIMIT_MS);
    expect(reconstructText(res.root)).toBe(source);
    expect(ms).toBeLessThan(LOOKAHEAD_LIMIT_MS);
  }, 30 * MAX_ATTEMPTS * LOOKAHEAD_LIMIT_MS);

  it("survives 1,000+ deterministic prefix-typing & chaos-mutation cases with 0 crashes, < 20 ms max, and 100% lossless round-trip", () => {
    const corpus: readonly string[] = [
      `package demo;
import java.util.*;
public class Main {
    public static void main(String[] args) {
        var list = new ArrayList<String>();
        for (int i = 0; i < 10; i++) {
            list.add("item-" + i);
        }
        list.forEach(s -> System.out.println(s));
    }
}`,
      `public record Point(double x, double y) {
    public double dist() {
        return Math.sqrt(x * x + y * y);
    }
}`,
      `class SwitchTest {
    String describe(Object o) {
        return switch (o) {
            case Integer i when i > 0 -> "pos";
            case String s -> s.trim();
            default -> "other";
        };
    }
}`,
    ];

    const chaosSnippets = [
      "<",
      ">",
      "(",
      ")",
      "{",
      "}",
      "[",
      "]",
      ";",
      "->",
      "::",
      "...",
      '"',
      '"""\n',
      "/*",
      "//",
      "„",
      "“",
      "class ",
      "record ",
      "switch (",
      "var ",
      "?",
      ":",
      "\u0000",
      "§",
    ];

    const rand = makePrng(0x2026_1101);
    let cases = 0;

    // 1. Every keystroke prefix of the corpus programs
    for (const prog of corpus) {
      for (let cut = 0; cut <= prog.length; cut++) {
        const prefix = prog.slice(0, cut);
        const { res, ms: dt } = timedParse(prefix, CASE_LIMIT_MS);
        expect(reconstructText(res.root)).toBe(prefix);
        expect(dt, `prefix cut=${cut} took ${dt.toFixed(2)} ms`).toBeLessThan(CASE_LIMIT_MS);
        cases++;
      }
    }

    // 2. 500 deterministic chaos mutations (insertions, deletions, splices, smart quotes)
    for (let i = 0; i < 500; i++) {
      const base = corpus[i % corpus.length]!;
      let mutated = base;
      const ops = 1 + Math.floor(rand() * 6);
      for (let op = 0; op < ops; op++) {
        const pos = Math.floor(rand() * (mutated.length + 1));
        const action = Math.floor(rand() * 3);
        if (action === 0) {
          const ins = chaosSnippets[Math.floor(rand() * chaosSnippets.length)]!;
          mutated = mutated.slice(0, pos) + ins + mutated.slice(pos);
        } else if (action === 1 && mutated.length > 0) {
          const delLen = 1 + Math.floor(rand() * Math.min(12, mutated.length - pos + 1));
          mutated = mutated.slice(0, pos) + mutated.slice(pos + delLen);
        } else {
          const ins = chaosSnippets[Math.floor(rand() * chaosSnippets.length)]!;
          mutated = mutated.slice(0, pos) + ins + mutated.slice(Math.min(mutated.length, pos + 3));
        }
      }

      const { res, ms: dt } = timedParse(mutated, CASE_LIMIT_MS);
      expect(reconstructText(res.root)).toBe(mutated);
      expect(dt, `chaos case #${i} took ${dt.toFixed(2)} ms`).toBeLessThan(CASE_LIMIT_MS);
      cases++;
    }

    expect(cases).toBeGreaterThanOrEqual(1000);
  });

  it("handles 15,000-element left-associative chains iteratively without RangeError in reconstructText or anonymizeCstSource", () => {
    const addChain = `class Chain { int f() { return ${Array.from({ length: 15_000 }, () => "1").join("+")}; } }`;
    const memberChain = `class Chain { Object f(Object root) { return root${".a".repeat(15_000)}; } }`;

    for (const src of [addChain, memberChain]) {
      const res = parseJava(src);
      expect(res.diagnostics).toEqual([]);
      expect(reconstructText(res.root)).toBe(src);

      const anon = anonymizeCstSource(src);
      expect(anon.length).toBeGreaterThan(15_000);
    }
  });
});
