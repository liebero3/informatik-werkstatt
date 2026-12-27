import { listCodeLocations, type SourceLocation, type SourceStepPoint } from "../bytecode/index.js";
import type { CompiledJavaArtifact } from "../compiler/compiler.js";
import type { RegisterVm } from "../vm/index.js";

/** Lines a call has reached, each with the first instructions of the statements started since. */
type ReachedLines = Map<number, Set<number>>;

interface Frame {
  readonly reached: ReachedLines;
  /** Line on which a pass has just started, before any other statement; otherwise 0. */
  passLine: number;
}

interface FunctionCode {
  readonly locations: readonly (readonly SourceLocation[])[];
  readonly steps: ReadonlyMap<number, SourceStepPoint>;
}

/** `true` if code in the middle of a statement is the first to reach `line`. */
function reachLine(reached: ReachedLines, line: number): boolean {
  if (reached.has(line)) return false;
  reached.set(line, new Set());
  return true;
}

/** `true` if the statement or loop pass starting with `step` is a new arrival at its line. */
function startStatement(frame: Frame, { line, pc, kind }: SourceStepPoint): boolean {
  const { reached } = frame;
  const started = reached.get(line);
  // After an update across several lines, the condition still belongs to the same pass.
  const isRunning = line === frame.passLine || line === Math.max(...reached.keys());
  frame.passLine = kind === "nextPass" ? line : 0;
  if (kind === "resumed") return reachLine(reached, line);
  for (const l of reached.keys()) if (l > line) reached.delete(l);
  if (kind !== "nextPass" && isRunning && started?.has(pc) === false) {
    // Another statement on the line that is already running, e.g. `a = 1; b = 2;`.
    started.add(pc);
    return false;
  }
  reached.set(line, new Set([pc]));
  return true;
}

/**
 * Tells when a running program gets to a source line, once per pass: coming back to a line within
 * one statement, e.g. to make a call after its arguments, is not a new arrival.
 *
 * Each call remembers the lines it has reached. Code runs in the order of the source text, except
 * where it goes back to the start of a statement. The lines from there on are then new again.
 *
 * Create it before the first instruction runs, and call `update` after every single one.
 */
export class LineEntryTracker {
  private readonly vm: RegisterVm;
  private readonly artifact: CompiledJavaArtifact;
  private readonly code: (FunctionCode | null)[] = [];
  /** One entry per active call. */
  private readonly frames: Frame[] = [];
  /** Lines that the next instruction is the first one to reach. */
  entered: readonly SourceLocation[] = [];
  /** `true` if the next instruction starts a statement or loop pass and is new on its line. */
  isNewStart = false;

  constructor(vm: RegisterVm, artifact: CompiledJavaArtifact) {
    this.vm = vm;
    this.artifact = artifact;
  }

  update(): void {
    const depth = this.vm.currentCallDepth;
    this.frames.length = Math.min(this.frames.length, depth + 1);
    while (this.frames.length <= depth) this.frames.push({ reached: new Map(), passLine: 0 });
    const frame = this.frames[depth]!;
    const pc = this.vm.currentPc;
    const code = this.vm.isHalted ? null : this.codeOf(this.vm.currentFunctionId);
    const step = code?.steps.get(pc);
    this.isNewStart = step !== undefined && startStatement(frame, step);
    this.entered =
      code?.locations[pc]?.filter(({ line }) =>
        step?.line === line ? this.isNewStart : reachLine(frame.reached, line),
      ) ?? [];
  }

  /** All lines at which `entered` can ever arrive. */
  listLocations(): readonly SourceLocation[] {
    return this.artifact.program.functions.flatMap(
      (_, id) => this.codeOf(id)?.locations.flat() ?? [],
    );
  }

  /** `null` for the standard library and for initial values of static fields and enum constants. */
  private codeOf(functionId: number): FunctionCode | null {
    let code = this.code[functionId];
    if (code === undefined) this.code[functionId] = code = this.loadCode(functionId);
    return code;
  }

  private loadCode(functionId: number): FunctionCode | null {
    const { program, lineTable, startValueFunctionIds } = this.artifact;
    const table = lineTable.functions[functionId];
    if (table === undefined || table.pcs.length === 0 || startValueFunctionIds.includes(functionId)) return null;
    return {
      locations: listCodeLocations(lineTable, functionId, program.functions[functionId]!.code.length),
      steps: new Map(table.steps.map((s) => [s.pc, s])),
    };
  }
}
