import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { analyzeProgram, typeToString, type ParameterSymbol } from "../semantics/index.js";
import { compileAndRunJavaWithStdlib, getStdlibSources } from "../stdlib/index.js";
import { HostId, type JavaHostRuntimeOptions } from "./host-runtime.js";

// A limit of the workshop ends the program: no `catch` and no `finally` runs. A mistake Java would
// report as well can be caught. This file lists both for everything a program calls outside the VM.
// Steps, time, output and memory are in `exceptions.test.ts`.

function run(body: string, options: Partial<JavaHostRuntimeOptions> = {}) {
  const source = `public class Main { public static void main(String[] args) {
    try {
      try { ${body} System.out.print("fertig"); } catch (Throwable t) { System.out.print("gefangen"); } finally { System.out.print(" finally"); }
    } catch (Error | RuntimeException e) { System.out.print(" wieder gefangen"); }
  } }`;
  const res = compileAndRunJavaWithStdlib([{ uri: "ws:///Main.java", source }], options);
  expect(res.diagnostics.filter((d) => d.severity === "error").map((d) => d.headline), body).toEqual([]);
  return { stdout: res.stdout, status: res.exitStatus, message: res.trap?.message };
}

/** Limit, program that reaches it, part of the message. */
const LIMITS: readonly (readonly [name: string, body: string, message: RegExp])[] = [
  ["width of a PixelCanvas", "new PixelCanvas(1025, 1);", /1025x1/],
  ["height of a PixelCanvas", "new PixelCanvas(1, 1025);", /1x1025/],
  ["number of PixelCanvas objects", "for (int i = 0; i < 65; i++) { new PixelCanvas(1, 1); }", /64/],
  ["points of a plot (x)", 'new Plot("t", "x", "y").line(new double[16385], new double[1], "a");', /x-array length 16385/],
  ["points of a plot (y)", 'new Plot("t", "x", "y").bar(new double[1], new double[16385], "a");', /y-array length 16385/],
  ["length of a repeated text", '"ab".repeat(2000000000);', /zu groß für den Speicher/],
  ["length of a text after replace", 'String s = "a".repeat(100000); s.replace("a", s);', /Speicher/],
  ["length of a formatted text", 'String.format("%999999999d", 1);', /zu langen Text/],
  ["dates in String.format", 'String.format("%tY", 1);', /Datum und Uhrzeit/],
  ["objects of an array in String.format", 'Object[] all = { new Main() }; String.format("%s", all);', /kein Array mit Objekten/],
  ["size of a pattern", '"a".split("(a{999}){999}");', /zu groß/],
  ["work for a pattern", '"a".repeat(200000).split("(a?){300}b");', /dauert zu lange/],
  ["kinds of patterns", '"a".split("(?=a)");', /Werkstatt/],
];

/** Mistakes that have the same exception classes as limits. */
const MISTAKES: readonly (readonly [name: string, body: string])[] = [
  ["PixelCanvas without width", "new PixelCanvas(0, 10);"],
  ["PixelCanvas with a negative height", "new PixelCanvas(10, -1);"],
  ["PixelCanvas without width that is also too high", "new PixelCanvas(0, 5000);"],
  ["negative number of repetitions", '"a".repeat(-1);'],
  ["number that is no character", "Character.toString(-1);"],
  ["negative capacity", "new java.util.ArrayList<String>(-1);"],
  ["closed Scanner", 'java.util.Scanner s = new java.util.Scanner("a"); s.close(); s.next();'],
  ["change of a list during a loop", "java.util.ArrayList<Integer> l = new java.util.ArrayList<>(); l.add(1); l.add(2); for (int x : l) { l.add(x); }"],
  ["remove() without next()", "java.util.ArrayList<Integer> l = new java.util.ArrayList<>(); l.iterator().remove();"],
  ["add() on the keys of a map", 'new java.util.HashMap<String, Integer>().keySet().add("a");'],
  ["number in a String[]", "Object[] all = new String[1]; all[0] = 1;"],
];

const STAGE_CLASSES = ["Turtle", "GridRobot", "GridWorld", "PixelCanvas", "Plot"];
const VALUES: Readonly<Record<string, string>> = { int: "1", double: "1.5", String: '"a"', "double[]": "new double[1]" };

describe("limits of what a program calls outside the VM", { timeout: 30_000 }, () => {
  it.each(LIMITS)("%s: cannot be caught", (_, body, message) => {
    const res = run(body);
    expect(res).toMatchObject({ status: "trap", stdout: "" });
    expect(res.message).toMatch(message);
  });

  it.each(MISTAKES)("%s: can be caught like in Java", (_, body) => {
    expect(run(body)).toEqual({ status: "ok", stdout: "gefangen finally", message: undefined });
  });

  it("every method of every stage: a full stage cannot be caught", () => {
    const reached = new Set<string>();
    /** A stage that accepts new canvases and nothing else. */
    const fullPort = (name: string, acceptsNew = true) =>
      new Proxy({} as never, {
        get: (_, member) => {
          reached.add(`${name}.${String(member)}`);
          if (member === "create" && acceptsNew) return () => 0;
          throw new Error("Die Bühne ist voll.");
        },
      });
    const options = { turtlePort: fullPort("turtle"), gridPort: fullPort("grid"), pixelPort: fullPort("pixel"), plotPort: fullPort("plot") };
    const { classes } = analyzeProgram(getStdlibSources());
    const defaults = (params: readonly ParameterSymbol[]): string => params.map(({ type }) => VALUES[typeToString(type)]!).join(", ");
    for (const className of STAGE_CLASSES) {
      const cls = classes.get(className)!;
      const newObject = className === "GridWorld" ? "" : `${className} x = new ${className}(${defaults(cls.constructors[0]!.params)});`;
      for (const method of cls.methods.filter((m) => m.visibility === "public")) {
        const res = run(`${newObject} ${method.isStatic ? className : "x"}.${method.name}(${defaults(method.params)});`, options);
        // `GridWorld.robot()` only creates an object.
        const expected = res.status === "ok" ? "fertig finally" : "";
        expect(res.stdout, `${className}.${method.name}`).toBe(expected);
      }
    }
    for (const body of ["new PixelCanvas(1, 1);", 'new Plot("t", "x", "y");']) {
      expect(run(body, { pixelPort: fullPort("pixel", false), plotPort: fullPort("plot", false) })).toMatchObject({ status: "trap", stdout: "" });
    }
    const stageFunctions = Object.keys(HostId).filter((id) => /^(?:TURTLE|GRID|PIXEL|PLOT)_/.test(id));
    expect([...reached]).toHaveLength(stageFunctions.length);
  });

  it("no new limit is forgotten", () => {
    const dir = dirname(fileURLToPath(import.meta.url));
    const found = readdirSync(dir)
      .filter((file) => /^(?:host|java)-.*(?<!\.test)\.ts$/.test(file))
      .flatMap((file) => [
        ...readFileSync(join(dir, file), "utf8").matchAll(
          /(?:trapKind: VmTrapKind\.|HostTrap\(\s*VmTrapKind\.|Java(?:Format|Regex)Error\(\s*")(\w+)"?,\s*(?:message: )?(.*?),?(?: \};?| \);?)?\n(?:\s*\/\/.*\n)?(?:\s*(isFinal: .*),\n)?/g,
        ),
      ])
      .map(([all, kind, message, isFinal]) => ({ isHostTrap: !all.startsWith("trapKind"), kind: kind!, text: `${kind} ${message}${isFinal === undefined ? "" : ` (${isFinal})`}` }));
    expect(found.length).toBeGreaterThan(40);

    // The name says that the program made a mistake, or that it is a limit in any case.
    const CLEAR =
      /^(?:NullPointer|\w*IndexOutOfBounds|ArrayStore|ClassCast|NumberFormat|InputMismatch|NoSuchElement|AssertionFailed|\w*Format\w*|PatternSyntax|OutOfMemory|UnsupportedOperation)(?:Exception|Error)$/;
    // A new one also belongs to `LIMITS` or `MISTAKES` above.
    expect(found.filter(({ kind }) => !CLEAR.test(kind)).map(({ text }) => text).sort()).toEqual([
      'ConcurrentModificationException "Die Sammlung wurde verändert, während eine Schleife sie durchläuft."',
      "IllegalArgumentException `Die Anzahl bei repeat darf nicht negativ sein: ${count}`",
      "IllegalArgumentException `Invalid PixelCanvas dimensions ${width}x${height}: must be in 1..1024` (isFinal: width >= 1 && height >= 1)",
      "IllegalArgumentException `Plot series x-array length ${xsRes.length} exceeds maximum ${MAX_PLOT_POINTS} points` (isFinal: true)",
      "IllegalArgumentException `Plot series y-array length ${ysRes.length} exceeds maximum ${MAX_PLOT_POINTS} points` (isFinal: true)",
      "IllegalArgumentException `Zu der Zahl ${codePoint} gibt es kein Unicode-Zeichen.`",
      "IllegalArgumentException err instanceof Error ? err.message : String(err) (isFinal: true)",
      "IllegalArgumentException msg",
      'IllegalStateException "Rufe vor jedem remove() einmal next() auf."',
      "IllegalStateException msg",
    ]);
    // Only `HostTrap` makes this kind final by itself; without it, only `add` on the keys of a map and the like have it.
    expect(found.filter(({ kind, isHostTrap }) => kind === "UnsupportedOperationException" && !isHostTrap).map(({ text }) => text)).toEqual([
      'UnsupportedOperationException message ?? "Diese Sammlung kann das nicht."',
    ]);
  });
});
