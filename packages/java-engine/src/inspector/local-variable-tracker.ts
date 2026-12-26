import type { CompiledJavaArtifact, LocalSlotDebugInfo } from "../compiler/compiler.js";
import type { RegisterVm } from "../vm/index.js";

interface TrackedFrame {
  readonly functionId: number;
  pc: number;
  /** Variables of this call that are in scope and hold a value. */
  readonly live: Set<LocalSlotDebugInfo>;
}

/**
 * Steps a VM and keeps track of which local variables have been given a value on the path that
 * was actually executed. The registers alone cannot tell: a skipped assignment leaves behind
 * whatever the register was used for before.
 *
 * Create it before the first instruction runs, and advance the VM only through `step`.
 */
export class LocalVariableTracker {
  private readonly vm: RegisterVm;
  private readonly slotsByFunction: CompiledJavaArtifact["functionLocalSlotsById"];
  private readonly frames: TrackedFrame[] = [];

  constructor(vm: RegisterVm, artifact: CompiledJavaArtifact) {
    this.vm = vm;
    this.slotsByFunction = artifact.functionLocalSlotsById;
    this.enterFrame();
  }

  /** Runs one instruction. */
  step(): void {
    this.vm.stepForward();
    const depth = this.vm.currentCallDepth;
    if (depth >= this.frames.length) {
      this.enterFrame();
      return;
    }
    this.frames.length = depth + 1;
    this.moveTo(this.frames[depth]!, this.vm.currentPc);
  }

  hasValue(depth: number, slot: LocalSlotDebugInfo): boolean {
    const frame = this.frames[depth];
    if (frame === undefined || !frame.live.has(slot)) return false;
    return slot.hidden?.some((r) => r.fromPc <= frame.pc && frame.pc < r.toPc) !== true;
  }

  private enterFrame(): void {
    const functionId = this.vm.currentFunctionId;
    const parameters = (this.slotsByFunction[functionId] ?? []).filter((s) => s.stores === undefined);
    this.frames.push({ functionId, pc: this.vm.currentPc, live: new Set(parameters) });
  }

  private moveTo(frame: TrackedFrame, pc: number): void {
    const cameFrom = frame.pc;
    frame.pc = pc;
    for (const slot of this.slotsByFunction[frame.functionId] ?? []) {
      if (pc < slot.fromPc || pc >= slot.toPc || slot.endPcs?.includes(pc) === true) {
        frame.live.delete(slot);
      } else if (slot.stores?.some((s) => s.toPc === pc && s.fromPc <= cameFrom && cameFrom < pc)) {
        frame.live.add(slot);
      }
    }
  }
}
