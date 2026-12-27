/**
 * Source line information for compiled bytecode (`@oide/java-engine/bytecode`).
 *
 * The table lives next to the bytecode and is only read by the debugger and for error
 * messages, so it costs nothing while a program runs. Clean-room MIT implementation.
 */

/** A bytecode position where stepping can stop, in front of a statement or loop pass. */
export interface SourceStepPoint {
  readonly pc: number;
  readonly file: number;
  readonly line: number;
  /** `true` if every arrival is a new execution of this line, e.g. the next pass of a loop. */
  readonly repeats: boolean;
}

/** Maps the bytecode of one function to source lines. */
export interface FunctionLineTable {
  /**
   * `true` for methods and constructors of the classes in `ProgramLineTable.files`, `false` for
   * the standard library and for code the compiler adds on its own.
   */
  readonly fromSource: boolean;
  /** First pc of each run in ascending order; a run ends where the next one starts. */
  readonly pcs: Uint32Array;
  /** 1-based source line per run; `0` marks compiler-generated and stdlib code. */
  readonly lines: Uint32Array;
  /** Index into `ProgramLineTable.files` per run. */
  readonly files: Uint32Array;
  readonly steps: readonly SourceStepPoint[];
  /**
   * Instructions that are no work of their own on their line: jumps, and storing a call result
   * that nobody reads.
   */
  readonly idlePcs: ReadonlySet<number>;
}

export interface ProgramLineTable {
  /** URIs of the source files the tables refer to. */
  readonly files: readonly string[];
  /** One table per function, indexed by function id. */
  readonly functions: readonly FunctionLineTable[];
}

export interface SourceLocation {
  readonly uri: string;
  /** 1-based source line. */
  readonly line: number;
}

/** Collects the line table of one function while its bytecode is emitted. */
export class LineTableBuilder {
  private readonly runs: { readonly pc: number; readonly file: number; readonly line: number }[] = [];
  private readonly steps: SourceStepPoint[] = [];
  private readonly idlePcs = new Set<number>();
  private currentFile = 0;
  private currentLine = 0;
  fromSource = false;

  get line(): number {
    return this.currentLine;
  }

  /** Assigns all instructions emitted from `pc` on to `line` (`0` = no source line). */
  setLine(pc: number, file: number, line: number): void {
    if (file === this.currentFile && line === this.currentLine) return;
    this.currentFile = file;
    this.currentLine = line;
    // Nothing was emitted since the last change: replace that run instead of keeping an empty one.
    if (this.runs[this.runs.length - 1]?.pc === pc) this.runs.pop();
    const last = this.runs[this.runs.length - 1];
    if (last === undefined ? line === 0 : last.file === file && last.line === line) return;
    this.runs.push({ pc, file, line });
  }

  /** Marks `pc` as the start of a statement (or loop pass) on `line`. */
  addStep(pc: number, file: number, line: number, repeats: boolean): void {
    if (line === 0) return;
    const last = this.steps[this.steps.length - 1];
    if (last?.pc === pc) {
      // Two statements start at the same instruction, e.g. `do` and the first line of its body.
      this.steps.pop();
      repeats ||= last.repeats && last.line === line;
    }
    this.steps.push({ pc, file, line, repeats });
  }

  addIdle(pc: number): void {
    this.idlePcs.add(pc);
  }

  build(): FunctionLineTable {
    return {
      fromSource: this.fromSource,
      pcs: Uint32Array.from(this.runs, (r) => r.pc),
      lines: Uint32Array.from(this.runs, (r) => r.line),
      files: Uint32Array.from(this.runs, (r) => r.file),
      steps: this.steps,
      idlePcs: this.idlePcs,
    };
  }
}

/**
 * For every instruction of a function the lines on which it does something. A statement counts
 * from its first instruction on, even if that belongs to a line further down. If it is the only
 * instruction there, as in `a =` with `b;` on the next line, it stands for both lines.
 */
export function listCodeLocations(
  table: ProgramLineTable,
  functionId: number,
  codeLength: number,
): readonly (readonly SourceLocation[])[] {
  const { pcs, lines, files, idlePcs, steps } = table.functions[functionId]!;
  const locations = new Array<readonly SourceLocation[]>(codeLength).fill([]);
  lines.forEach((line, i) => {
    if (line === 0) return;
    const location = [{ uri: table.files[files[i]!]!, line }];
    for (let pc = pcs[i]!; pc < (pcs[i + 1] ?? codeLength); pc++) {
      if (!idlePcs.has(pc)) locations[pc] = location;
    }
  });
  for (const { pc, file, line } of steps) {
    const operand = locations[pc]![0];
    const isOnly = operand?.line !== line && operand?.line !== locations[pc + 1]?.[0]?.line;
    const statement = { uri: table.files[file]!, line };
    locations[pc] = operand !== undefined && isOnly ? [statement, operand] : [statement];
  }
  return locations;
}

/** Source location of the instruction at `pc`, or `null` for code without a source line. */
export function lookupSourceLocation(
  table: ProgramLineTable,
  functionId: number,
  pc: number,
): SourceLocation | null {
  const fn = table.functions[functionId];
  if (fn === undefined) return null;
  let low = 0;
  let high = fn.pcs.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (fn.pcs[mid]! <= pc) low = mid + 1;
    else high = mid;
  }
  if (low === 0) return null;
  const line = fn.lines[low - 1]!;
  return line === 0 ? null : { uri: table.files[fn.files[low - 1]!]!, line };
}

/**
 * Innermost active call that runs code with a source line, with the line it is about to run or
 * failed on. Calls into the standard library are thus reported at the line that made the call.
 */
export function findInnermostSourceFrame<
  Frame extends { readonly functionId: number; readonly pc: number },
>(
  table: ProgramLineTable,
  callStack: readonly Frame[],
): { readonly frame: Frame; readonly location: SourceLocation } | null {
  for (let i = callStack.length - 1; i >= 0; i--) {
    const frame = callStack[i]!;
    // Waiting frames store the pc after their CALL, which may already belong to the next line.
    const pc = i === callStack.length - 1 ? frame.pc : frame.pc - 1;
    const location = lookupSourceLocation(table, frame.functionId, pc);
    if (location !== null) return { frame, location };
  }
  return null;
}

/**
 * Line of the learner's code that caused a runtime error. For an exception that is where it was
 * created: on its way it may have run through `finally` blocks or been thrown again.
 */
export function findTrapLocation(
  table: ProgramLineTable,
  trap: { readonly origin?: readonly { readonly functionId: number; readonly pc: number }[] },
  callStack: readonly { readonly functionId: number; readonly pc: number }[],
): SourceLocation | null {
  const origin = trap.origin !== undefined ? findInnermostSourceFrame(table, trap.origin) : null;
  return (origin ?? findInnermostSourceFrame(table, callStack))?.location ?? null;
}
