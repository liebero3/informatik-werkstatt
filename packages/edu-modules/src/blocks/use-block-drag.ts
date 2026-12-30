import type { RefObject } from "preact";
import { useCallback, useLayoutEffect, useRef, useState } from "preact/hooks";
import {
  findDropTarget,
  getScrollSpeed,
  isDragStart,
  type Box,
  type DropTarget,
  type DropZones,
  type Pointer,
} from "./drag-controller.js";
import type { InsertionPoint } from "./selection.js";

export interface BlockDrag {
  readonly blockId: string;
  /** What happens on release; `null` puts the block back. */
  readonly target: DropTarget | null;
}

interface DragSession {
  readonly blockId: string;
  readonly block: Element;
  readonly start: Pointer;
  /** Removes every listener and stops the frame loop. */
  readonly controller: AbortController;
  now: Pointer;
  hasStarted: boolean;
}

/** Reads the screen positions fresh each time, because the program can scroll during a drag. */
function measureZones(pane: Element, block: Element): DropZones | null {
  const boxOf = (selector: string): Box | null =>
    pane.querySelector(selector)?.getBoundingClientRect() ?? null;
  const program = boxOf(".oide-blk-viewport");
  return program === null
    ? null
    : {
        program,
        binButton: boxOf("[data-bin=button]"),
        palette: boxOf("[data-bin=palette]"),
        places: [...pane.querySelectorAll<HTMLElement>("[data-drop-point]")]
          .filter((element) => !block.contains(element))
          .map((element) => ({
            point: JSON.parse(element.dataset["dropPoint"]!) as InsertionPoint,
            box: element.getBoundingClientRect(),
            isMagnetic: element.matches(".oide-blk-seam"),
          })),
      };
}

export interface UseBlockDragOptions {
  readonly paneRef: RefObject<HTMLElement | null>;
  /** Whenever this changes, a visible drag is dropped without any effect. */
  readonly source: string;
  readonly isEnabled: boolean;
  readonly onDrop: (blockId: string, target: DropTarget) => void;
}

/**
 * For `mousedown` on a grip. Safari selects text while the mouse moves, even though the grip itself
 * cannot be selected, and the next drag would then carry that text along instead of the block.
 */
export function preventTextSelection(event: MouseEvent): void {
  event.preventDefault();
  // The other half of what the browser would have done: a tap elsewhere leaves a text field.
  if (document.activeElement instanceof HTMLElement) {
    document.activeElement.blur();
  }
}

/**
 * Drags blocks by their grip with mouse, finger or pen. Nothing is changed before the release;
 * a cancelled pointer (palm, system gesture), Escape or a release elsewhere change nothing.
 */
export function useBlockDrag({ paneRef, source, isEnabled, onDrop }: UseBlockDragOptions) {
  const [drag, setDrag] = useState<BlockDrag | null>(null);
  const pictureRef = useRef<HTMLDivElement | null>(null);
  const sessionRef = useRef<DragSession | null>(null);
  const clickGuardRef = useRef<AbortController | null>(null);
  const onDropRef = useRef(onDrop);
  onDropRef.current = onDrop;

  const endDrag = useCallback(() => {
    sessionRef.current?.controller.abort();
    sessionRef.current = null;
    setDrag(null);
  }, []);

  // Also runs when the editor goes away.
  useLayoutEffect(() => endDrag, [endDrag, isEnabled]);

  // Touching a grip can complete a number in a field: that alone must not stop the drag.
  useLayoutEffect(() => {
    if (sessionRef.current?.hasStarted === true) {
      endDrag();
    }
  }, [endDrag, source]);

  const startDrag = useCallback(
    (blockId: string, event: PointerEvent) => {
      const grip = event.currentTarget as HTMLElement;
      const pane = paneRef.current;
      const block = grip.closest("[data-block-id]");
      if (
        !isEnabled ||
        !event.isPrimary ||
        event.button !== 0 ||
        pane === null ||
        block === null ||
        block.getAttribute?.("data-locked") === "true" ||
        block.querySelector?.('[data-locked="true"]') != null
      ) {
        return;
      }
      endDrag();
      const { pointerId } = event;
      const session: DragSession = {
        blockId,
        block,
        start: { x: event.clientX, y: event.clientY },
        controller: new AbortController(),
        now: { x: event.clientX, y: event.clientY },
        hasStarted: false,
      };
      sessionRef.current = session;
      grip.setPointerCapture(pointerId);
      // The click that some browsers send after a drag is not a tap on the block.
      clickGuardRef.current?.abort();
      clickGuardRef.current = new AbortController();
      grip.addEventListener(
        "click",
        (e) => {
          if (session.hasStarted) {
            e.stopPropagation();
          }
        },
        { signal: clickGuardRef.current.signal },
      );

      const findTarget = (): DropTarget | null => {
        const zones = measureZones(pane, block);
        return zones === null ? null : findDropTarget(session.now, zones);
      };

      const showFrame = (elapsedMs: number): void => {
        const target = findTarget();
        const program = pane.querySelector(".oide-blk-viewport > .oide-blk-tree");
        if (program !== null && target?.kind !== "bin") {
          const speed = getScrollSpeed(session.start, session.now, program.getBoundingClientRect());
          program.scrollTop += (speed * Math.min(elapsedMs, 50)) / 1000;
        }
        setDrag((shown) =>
          shown !== null && JSON.stringify(shown.target) === JSON.stringify(target)
            ? shown
            : { blockId, target },
        );
        const picture = pictureRef.current;
        const layer = picture?.parentElement?.getBoundingClientRect();
        if (picture != null && layer !== undefined) {
          // Below the pointer, so the mark at the drop point stays in view.
          const { x, y } = session.now;
          picture.style.transform = `translate(${x - layer.left - 12}px, ${y - layer.top + 10}px)`;
          picture.style.visibility = "visible";
        }
      };

      const runFrames = (previous: number): void => {
        requestAnimationFrame((time) => {
          if (!session.controller.signal.aborted) {
            showFrame(time - previous);
            runFrames(time);
          }
        });
      };

      const { signal } = session.controller;
      // On the window, so the end of the drag also arrives if the browser drops the capture.
      const listen = (
        type: "pointermove" | "pointerup" | "pointercancel" | "lostpointercapture",
        handle: (event: PointerEvent) => void,
      ): void =>
        window.addEventListener(
          type,
          (e) => {
            if (e.pointerId === pointerId) {
              handle(e);
            }
          },
          { signal, capture: true },
        );
      listen("pointermove", (e) => {
        if (e.pointerType === "mouse" && e.buttons === 0) {
          endDrag(); // released where the browser did not tell
          return;
        }
        session.now = { x: e.clientX, y: e.clientY };
        if (!session.hasStarted && isDragStart(session.start, session.now)) {
          session.hasStarted = true;
          showFrame(0);
          runFrames(performance.now());
        }
      });
      listen("pointerup", (e) => {
        session.now = { x: e.clientX, y: e.clientY };
        const target = session.hasStarted ? findTarget() : null;
        endDrag();
        if (target !== null) {
          onDropRef.current(blockId, target);
        }
      });
      listen("pointercancel", endDrag);
      // Not at once: a release that arrives right after it still counts.
      listen("lostpointercapture", () => {
        setTimeout(() => {
          if (!signal.aborted) {
            endDrag();
          }
        });
      });
      // A system drag of selected text would swallow all further pointer events.
      window.addEventListener("dragstart", (e) => e.preventDefault(), { signal, capture: true });
      window.addEventListener(
        "keydown",
        (e) => {
          if (e.key === "Escape" && session.hasStarted) {
            e.preventDefault();
            endDrag();
          }
        },
        { signal, capture: true },
      );
    },
    [endDrag, isEnabled, paneRef],
  );

  return { drag, pictureRef, startDrag };
}
