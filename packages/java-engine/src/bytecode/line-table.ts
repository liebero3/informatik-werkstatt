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
  /** Number of conditional parts around it: branches of statements and expressions, loop bodies. */
  readonly depth: number;
  /**
   * End of the innermost such part: from this instruction on the code belongs to the
   * surrounding step again. Missing at depth 0.
   */
  readonly endPc?: number;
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
   * Instructions that are no work left on their line: jumps, and storing a call result that
   * nobody reads.
   */
  readonly idlePcs: ReadonlySet<number>;
  /** Number of instructions. */
  readonly length: number;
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
  readonly steps: SourceStepPoint[] = [];
  private readonly idlePcs = new Set<number>();
  /** First pc of each conditional part that is being compiled, outermost first. */
  private readonly parts: number[] = [];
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
    this.steps.push({ pc, file, line, repeats, depth: this.parts.length });
  }

  /** Starts code that only runs under a condition, e.g. a branch of `?:` or the body of a loop. */
  beginPart(pc: number): void {
    this.parts.push(pc);
  }

  /** The conditional code ends in front of `pc`, and all steps inside it with it. */
  endPart(pc: number): void {
    const fromPc = this.parts.pop() ?? pc;
    for (let i = this.steps.length - 1; i >= 0 && this.steps[i]!.pc >= fromPc; i--) {
      this.steps[i] = { endPc: pc, ...this.steps[i]! };
    }
  }

  /** `true` if the surrounding step has code on `line` in front of `pc` that always runs with it. */
  isLineInUse(pc: number, file: number, line: number): boolean {
    const owner = this.steps.findLast((s) => s.endPc === undefined);
    if (owner === undefined) return false;
    if (owner.line === line && owner.file === file) return true;
    let end = pc;
    for (let i = this.runs.length - 1; i >= 0 && end > owner.pc; i--) {
      const run = this.runs[i]!;
      for (let p = Math.max(run.pc, owner.pc); run.line === line && run.file === file && p < end; p++) {
        if (!this.idlePcs.has(p) && findStep(this, p) === owner) return true;
      }
      end = run.pc;
    }
    return false;
  }

  addIdle(pc: number): void {
    this.idlePcs.add(pc);
  }

  build(length: number): FunctionLineTable {
    return {
      fromSource: this.fromSource,
      pcs: Uint32Array.from(this.runs, (r) => r.pc),
      lines: Uint32Array.from(this.runs, (r) => r.line),
      files: Uint32Array.from(this.runs, (r) => r.file),
      steps: this.steps,
      idlePcs: this.idlePcs,
      length,
    };
  }
}

/** Innermost step that all instructions from `pc` to `lastPc` are part of. */
export function findStep(
  table: { readonly steps: readonly SourceStepPoint[] },
  pc: number,
  lastPc = pc,
): SourceStepPoint | undefined {
  return table.steps.findLast((s) => s.pc <= pc && lastPc < (s.endPc ?? Infinity));
}

/** Splits the code on a line into the pieces that belong to different steps. */
function codePieces(
  table: FunctionLineTable,
  file: number,
  line: number,
): { readonly pc: number; readonly step: SourceStepPoint | undefined }[] {
  // A statement may start on the line although its first instruction is further down.
  const starts = new Set(table.steps.filter((s) => s.line === line && s.file === file).map((s) => s.pc));
  table.lines.forEach((l, i) => {
    if (l !== line || table.files[i] !== file) return;
    let step: SourceStepPoint | null | undefined = null;
    for (let pc = table.pcs[i]!; pc < (table.pcs[i + 1] ?? table.length); pc++) {
      if (table.idlePcs.has(pc)) continue;
      const owner = findStep(table, pc);
      if (owner !== step) starts.add(pc);
      step = owner;
    }
  });
  return [...starts].sort((a, b) => a - b).map((pc) => ({ pc, step: findStep(table, pc) }));
}

/**
 * Line where a breakpoint on `line` has to stop so that it is hit whenever the code on that line
 * runs: `line` itself if stepping stops there every time, otherwise the line of the step around
 * all of that code. `null` if the function has no code on `line`.
 */
export function findBreakpointLine(
  table: FunctionLineTable,
  file: number,
  line: number,
): number | null {
  const pieces = codePieces(table, file, line);
  if (pieces.length === 0) return null;
  if (pieces.every((p) => p.step?.line === line)) return line;
  const around = findStep(table, pieces[0]!.pc, pieces[pieces.length - 1]!.pc);
  if (around === undefined) return null;
  // The rest of one statement, then the next one starts: `+ f(); x = 1;`.
  const next = pieces.some((p) => p.step?.line === line && p.step.depth === around.depth);
  return next ? line : around.line;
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
