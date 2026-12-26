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
  /** Whenever this changes, a running drag is dropped without any effect. */
  readonly source: string;
  readonly isEnabled: boolean;
  readonly onDrop: (blockId: string, target: DropTarget) => void;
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
  useLayoutEffect(() => endDrag, [endDrag, isEnabled, source]);

  const startDrag = useCallback(
    (blockId: string, event: PointerEvent) => {
      const grip = event.currentTarget as HTMLElement;
      const pane = paneRef.current;
      const block = grip.closest("[data-block-id]");
      if (!isEnabled || !event.isPrimary || event.button !== 0 || pane === null || block === null) {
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
        const program = pane.querySelector(".oide-blk-viewport > .oide-blk-tree");
        if (program !== null) {
          const speed = getScrollSpeed(session.start, session.now, program.getBoundingClientRect());
          program.scrollTop += (speed * Math.min(elapsedMs, 50)) / 1000;
        }
        const target = findTarget();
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
      const listen = (type: string, handle: (event: PointerEvent) => void): void =>
        grip.addEventListener(
          type,
          (e) => {
            if ((e as PointerEvent).pointerId === pointerId) {
              handle(e as PointerEvent);
            }
          },
          { signal },
        );
      listen("pointermove", (e) => {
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
      listen("lostpointercapture", endDrag);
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
