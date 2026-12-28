import { describe, expect, it } from "vitest";
import { MAX_STDOUT_BYTES, runPython } from "./vm.js";

function run(program: string) {
  const result = runPython(program);
  return { ...result, line: result.diagnostics[0]?.line, message: result.diagnostics[0]?.messageDe };
}

/** Expression and its `repr`, recorded with CPython 3.14. */
const RESULTS: readonly (readonly [expression: string, repr: string])[] = [
  ["sorted([('Anna',3),('Bob',1),('Cem',2)], key=lambda p: p[1])", "[('Bob', 1), ('Cem', 2), ('Anna', 3)]"],
  ["sorted([3,1,2], reverse=True)", "[3, 2, 1]"],
  ["sorted(['bb','a','cc','d'], key=len, reverse=True)", "['bb', 'cc', 'a', 'd']"],
  ["sorted([2,1], key=None)", "[1, 2]"],
  ["max({'a':1,'b':3,'c':2}, key={'a':1,'b':3,'c':2}.get)", "'b'"],
  ["max(['aa','b','cc'], key=len)", "'aa'"],
  ["min(['aa','b','c'], key=len)", "'b'"],
  ["max(3, -5, key=abs)", "-5"],
  ["max([], default=0)", "0"],
  ["min([], default=None)", "None"],
  ["list(enumerate(['a','b'], start=1))", "[(1, 'a'), (2, 'b')]"],
  ["list(enumerate(['a','b'], 1))", "[(1, 'a'), (2, 'b')]"],
  ["list(enumerate(iterable=['a']))", "[(0, 'a')]"],
  ["dict(zip(['a','b'],[1,2]))", "{'a': 1, 'b': 2}"],
  ["dict([('a',1)], b=2)", "{'a': 1, 'b': 2}"],
  ["dict(a=1)", "{'a': 1}"],
  ["dict(['ab','cd'])", "{'a': 'b', 'c': 'd'}"],
  ["'...Hallo!...'.strip('.')", "'Hallo!'"],
  ["'xyHalloyx'.strip('xy')", "'Hallo'"],
  ["' a '.strip()", "'a'"],
  ["' a '.strip(None)", "'a'"],
  ["'a,b,c'.split(',',1)", "['a', 'b,c']"],
  ["'a,b,c'.split(',', maxsplit=1)", "['a', 'b,c']"],
  ["'a,b,c'.split(sep=',')", "['a', 'b', 'c']"],
  ["'  a  b  c '.split(None, 1)", "['a', 'b  c ']"],
  ["'  a  b  c '.split(maxsplit=1)", "['a', 'b  c ']"],
  ["' a b '.split(None, 0)", "['a b ']"],
  ["'a,b'.split(',', 0)", "['a,b']"],
  ["'a,b,c'.split(',', -1)", "['a', 'b', 'c']"],
  ["' a '.split(None,1)", "['a']"],
  ["''.split(None,1)", "[]"],
  ["'a--b--c'.split('--',1)", "['a', 'b--c']"],
  ["'abcabc'.find('a',1)", "3"],
  ["'abcabc'.find('a',1,3)", "-1"],
  ["'abcabc'.find('c',-2)", "5"],
  ["'abc'.find('',3)", "3"],
  ["'abc'.find('',4)", "-1"],
  ["'abc'.find('',2,1)", "-1"],
  ["'abc'.find('b',None,None)", "1"],
  ["'aaa'.replace('a','b',1)", "'baa'"],
  ["'aaa'.replace('a','b',count=2)", "'bba'"],
  ["'aaa'.replace('a','b',-1)", "'bbb'"],
  ["'aaa'.replace('a','b',0)", "'aaa'"],
  ["'abc'.replace('','-',2)", "'-a-bc'"],
  ["'abc'.replace('','-')", "'-a-b-c-'"],
  ["'abc'.replace('','-',0)", "'abc'"],
  ["'Hallo'.startswith('l',2)", "True"],
  ["'Hallo'.startswith('Hal',0,2)", "False"],
  ["'Hallo'.endswith('l',0,4)", "True"],
  ["'abc'.startswith('',4)", "False"],
  ["{'a':1}.get('b',0)", "0"],
  ["{'a':1}.pop('b',7)", "7"],
  ["sum([1,2],start=10)", "13"],
  ["sum([1,2],10)", "13"],
  ["round(2.567, ndigits=2)", "2.57"],
  ["round(number=2.6)", "3"],
  ["int('1_000')", "1000"],
  ["int(' -42 ')", "-42"],
  ["int('+7')", "7"],
  ["int('0x1f',16)", "31"],
  ["int('ff',16)", "255"],
  ["int('0b101',2)", "5"],
  ["int('101',base=2)", "5"],
  ["int('0o17',8)", "15"],
  ["int('z',36)", "35"],
  ["int(3.9)", "3"],
  ["int(-3.9)", "-3"],
  ["float(' 3.5 ')", "3.5"],
  ["float('1_000.5')", "1000.5"],
  ["float('.5')", "0.5"],
  ["float('5.')", "5.0"],
  ["float('1e3')", "1000.0"],
  ["float('-2')", "-2.0"],
  ["'a'*True", "'a'"],
  ["[1,2][True]", "2"],
  ["len(str(list(range(100))))", "390"],
  ["str([[[[[[1]]]]]])", "'[[[[[[1]]]]]]'"],
  ["math.log(8, 2)", "3.0"],
];

/** Expressions for which CPython 3.14 raises a TypeError, a ValueError or a SyntaxError. */
const REJECTED: readonly string[] = [
  "sorted([1,2], None)",
  "sorted([1,2], revers=True)",
  "sorted()",
  "sorted([2,1], key=5)",
  "max(1, 2, default=0)",
  "max([])",
  "max()",
  "max([1], foo=1)",
  "list(enumerate(['a'], 1, start=2))",
  "list(enumerate(['a'], 1.0))",
  "list(enumerate(['a'], begin=1))",
  "dict([1,2])",
  "dict([(1,2,3)])",
  "dict(5)",
  "dict({}, {})",
  "'a'.strip(1)",
  "'abc'.split('')",
  "'abc'.split(1)",
  "'abc'.find('a',1.0)",
  "'aaa'.replace('a')",
  "'A'.lower(1)",
  "','.join(['a'],['b'])",
  "[1].append(1,2)",
  "[1].append()",
  "[1].append(x=1)",
  "[1].pop(0,1)",
  "[1].pop(0.0)",
  "[1].copy(1)",
  "[1].sort(True)",
  "[2,1].sort(reversed=True)",
  "{'a':1}.get('b',default=0)",
  "{'a':1}.get()",
  "{'a':1}.keys(1)",
  "sum(start=1)",
  "round(2.567, 2.0)",
  "len([1],[2])",
  "len()",
  "abs(1,2)",
  "int('3.7')",
  "int('12abc')",
  "int('1__0')",
  "int('_1')",
  "int('- 7')",
  "int('')",
  "int('1e3')",
  "int('0x1f')",
  "int('12',2)",
  "int('10',1)",
  "int('10',37)",
  "int(3.9,10)",
  "int('5',10.0)",
  "int(None)",
  "int('5',5,5)",
  "float('')",
  "float('0x10')",
  "float('3,5')",
  "float('.')",
  "float('1e')",
  "float('1_')",
  "range(4.0)",
  "range(10/2)",
  "list(range(1,2.0))",
  "range(5, step=2)",
  "range()",
  "range(1,2,3,4)",
  "[1,2,3,4][4/2]",
  "[1,2,3,4][1.0:]",
  "[1,2,3][:2.0]",
  "(1,2)[1.0]",
  "'abc'[1.0]",
  "range(5)[1.0]",
  "'a'*2.0",
  "2.0*'a'",
  "[0]*2.0",
  "chr(65.0)",
  "chr(65,66)",
  "ord('a','b')",
  "str(1,2,3)",
  "bool(1,2)",
  "list([1],[2])",
  "math.sqrt(4, 2)",
  "math.sqrt()",
  "math.floor(x=2)",
  "math.pow(2)",
  "f(a=1, a=2)",
  "list(reversed([1,2],[3]))",
  "input('a','b')",
  "type(1,2)",
  "list(zip([1],[2],foo=1))",
];

describe("built-in functions compared with CPython", () => {
  it.each(RESULTS)("%s", (expression, repr) => {
    const { stdout, message } = run(`import math\nprint([${expression}])`);
    expect(message).toBeUndefined();
    expect(stdout).toBe(`[${repr}]\n`);
  });

  it.each(REJECTED)("rejects %s", (expression) => {
    // `f` is for the one syntax error of the list, a repeated argument.
    const { exitStatus } = run(`import math\ndef f(a):\n    return a\n${expression}`);
    expect(exitStatus).toBe(expression.startsWith("f(") ? "syntax_error" : "runtime_error");
  });

  it("names the wrong argument and the allowed ones", () => {
    const messageOf = (code: string) => run(code).message;
    expect(messageOf("sorted([2, 1], revers=True)")).toBe(
      "sorted() kennt das Argument 'revers' nicht. Mit Namen erlaubt: key, reverse.",
    );
    expect(messageOf("[1].append(1, 2)")).toBe(
      "list.append() erwartet genau 1 Argument, aber 2 erhalten.",
    );
    expect(messageOf("range(5, step=2)")).toBe("range() kennt keine Argumente mit Namen wie 'step'.");
    expect(messageOf("print(1, toString='x')")).toBe(
      "print() kennt das Argument 'toString' nicht. Mit Namen erlaubt: sep, end, flush.",
    );
    expect(messageOf("def f(a):\n    return a\nf(a=1, a=2)")).toBe(
      "Das Argument 'a' steht doppelt im Aufruf.",
    );
    expect(messageOf("range(10 / 2)")).toBe(
      "range-Ende muss eine ganze Zahl sein, keine Kommazahl (5.0). Ganzzahlig teilst du mit //.",
    );
  });

  it("sorts a list in place by a key and keeps the order of equal values", () => {
    const { stdout } = run(`
personen = [("Anna", 3), ("Bob", 1), ("Cem", 3), ("Dana", 1)]
personen.sort(key=lambda p: p[1], reverse=True)
print(personen)
personen.sort()
print(personen)
`);
    expect(stdout).toBe(
      "[('Anna', 3), ('Cem', 3), ('Bob', 1), ('Dana', 1)]\n" +
        "[('Anna', 3), ('Bob', 1), ('Cem', 3), ('Dana', 1)]\n",
    );
  });

  it("shows a list as empty while it is sorted, and reports a change", () => {
    const sortWith = (body: string) =>
      run(`xs = [3, 1, 2]\nseen = []\ndef k(x):\n    ${body}\n    return x\nxs.sort(key=k)\nprint(xs, seen)`);
    expect(sortWith("seen.append(len(xs))").stdout).toBe("[1, 2, 3] [0, 0, 0]\n");
    expect(sortWith("xs.clear()").stdout).toBe("[1, 2, 3] []\n");
    expect(sortWith("xs.append(9)")).toMatchObject({
      exitStatus: "runtime_error",
      line: 6,
      message: "Die Liste wurde verändert, während sort() sie sortiert.",
      finalLocals: { xs: "[1, 2, 3]" },
    });
    expect(sortWith("xs.pop()")).toMatchObject({
      exitStatus: "runtime_error",
      line: 4,
      finalLocals: { xs: "[3, 1, 2]" },
    });
  });

  it("makes no int that Python does not have", () => {
    expect(run("import math\nprint(math.atan2(int('-0'), -1) > 0, math.atan2(round(-0.4), -1) > 0)").stdout).toBe(
      "True True\n",
    );
    for (const code of ["int('9' * 400)", "int('-' + '9' * 400)", "int('1' * 1025, 2)"]) {
      expect(run(code).exitStatus, code).toBe("runtime_error");
    }
  });

  it("uses the arguments of print()", () => {
    expect(run("print(1, 2, sep='', end='!')").stdout).toBe("12!");
    expect(run("print(1, 2, sep=None, end=None, flush=True)").stdout).toBe("1 2\n");
    expect(run("print(1, sep=5)").exitStatus).toBe("runtime_error");
  });
});

describe("complete output", () => {
  const squares = Array.from({ length: 30 }, (_, i) => i * i).join(", ");

  it("prints long lists, tuples, dictionaries and deep nesting completely", () => {
    const { stdout } = run(`
q = [i * i for i in range(30)]
print(q)
print(f"{q}", str(q) == f"{q}")
print(tuple(q))
print(dict(enumerate(q)))
print([[[[[[1]]]]]])
`);
    const entries = Array.from({ length: 30 }, (_, i) => `${i}: ${i * i}`).join(", ");
    expect(stdout.split("\n")).toEqual([
      `[${squares}]`,
      `[${squares}] True`,
      `(${squares})`,
      `{${entries}}`,
      "[[[[[[1]]]]]]",
      "",
    ]);
  });

  it("keeps the short form for the variables of the debugger", () => {
    const { finalLocals } = run("q = [i * i for i in range(30)]");
    expect(finalLocals["q"]).toMatch(/^\[0, 1, 4, .*, 529, \.\.\.\]$/);
  });

  it("reports texts that are too long instead of cutting them off", () => {
    const wide = "a = ['x' * 100] * 100\nb = [a] * 100\nc = [b] * 100\n";
    const printed = run(`${wide}print(c)`);
    expect(printed.exitStatus).toBe("output_limit");
    expect(printed.stdout.length).toBeLessThanOrEqual(MAX_STDOUT_BYTES);
    for (const code of [
      "s = str(c)",
      "s = f'{c}'",
      "from werkstatt import Turtle\nTurtle().write(c)",
      "from werkstatt import GridWorld\nGridWorld().set_label(0, 0, c)",
      "from werkstatt import add\ns = add('', c)",
    ]) {
      expect(run(wide + code).exitStatus, code).toBe("memory_limit");
    }
  });

  it("ends cleanly when a list is nested too deeply to print", () => {
    const nested = (levels: number) =>
      run(`a = []\nfor _ in range(${levels}):\n    a = [a]\nprint(a)`);
    expect(nested(1_000).stdout).toBe(`${"[".repeat(1_001)}${"]".repeat(1_001)}\n`);
    for (const levels of [1_001, 60_000]) {
      const { exitStatus, line, message } = nested(levels);
      expect(exitStatus).toBe("runtime_error");
      expect(line).toBe(4);
      expect(message).toBe(
        "Hier stecken zu viele Listen oder Wörterbücher ineinander, um sie als Text zu zeigen.",
      );
    }
  });

  it("names the right line for a list nested too deeply after a call in the same line", () => {
    const start = "def f():\n    return 1\na = []\nfor _ in range(1001):\n    a = [a]\n";
    for (const code of ["print(f(), a)", "x = (f(), str(a))", "s = f'{f()} {a}'"]) {
      expect(run(start + code), code).toMatchObject({ exitStatus: "runtime_error", line: 6 });
    }
    expect(run(`${start}s = f"""eins\nzwei {f()}\n{a}"""`).line).toBe(8);
  });
});

describe("errors inside f-strings", () => {
  const positionOf = (program: string) => {
    const [diagnostic] = runPython(program).diagnostics;
    return [diagnostic?.line, diagnostic?.col];
  };

  it("names the line of the error", () => {
    const start = 'name = "Anna"\nstadt = "Bonn"\na = 1\n\n';
    expect(positionOf(`${start}print(f"{name} wohnt in {stat}")`)).toEqual([5, 1]);
    expect(positionOf(`${start}print(f"{a / 0}")`)).toEqual([5, 1]);
    expect(positionOf(`${start}print(f"{a + f'{stat}'}")`)).toEqual([5, 1]);
  });

  it("names line and column of a syntax error", () => {
    expect(positionOf('a = 1\nprint(f"Wert: {a $ 2}")')).toEqual([2, 18]);
    expect(positionOf('a = 1\nprint(f"Wert: { a+}")')).toEqual([2, 19]);
    expect(positionOf('a = 1\nprint(f"Wert: {}")')).toEqual([2, 16]);
    expect(positionOf('a = 1\nprint(f"Wert: }")')).toEqual([2, 15]);
  });

  it("counts the lines of a multi-line text", () => {
    expect(positionOf('print(f"""eins\nzwei\n{stat}""")')).toEqual([3, 1]);
    expect(positionOf('print(f"""eins\n zwei {1 $ 2}""")')).toEqual([2, 10]);
    expect(positionOf('print(f"eins \\\n zwei {stat}")')).toEqual([2, 1]);
    expect(positionOf('s = "a"\nprint(f"""eins\nzwei\n{s:.2f}""")')).toEqual([4, 1]);
    expect(positionOf('s = "a"\nprint(f"""eins\nzwei\n{s:04d}""")')).toEqual([4, 1]);
    expect(positionOf('s = "a" * 16000\nprint(f"""eins\n{s}\n{s}""")')).toEqual([4, 1]);
  });

  it("still joins lines that end with a backslash", () => {
    expect(run('a = 1\nprint(f"eins \\\nzwei {a + \\\n 1 \\\n}")').stdout).toBe("eins zwei 2\n");
  });
});
