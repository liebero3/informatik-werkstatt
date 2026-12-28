import type { HTMLAttributes } from "preact";
import { useRef } from "preact/hooks";
import { useDialogFocusTrap, type UseDialogFocusTrapOptions } from "./focus-trap.js";

export type DialogBoxProps = HTMLAttributes<HTMLDivElement> & UseDialogFocusTrapOptions;

/** The element of a modal dialog. Exactly as long as it is in the page, keys and focus belong to it. */
export function DialogBox({
  initialFocusRef,
  restoreFocusRef,
  onEscape,
  ...attributes
}: DialogBoxProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useDialogFocusTrap(true, dialogRef, {
    ...(initialFocusRef !== undefined ? { initialFocusRef } : {}),
    ...(restoreFocusRef !== undefined ? { restoreFocusRef } : {}),
    ...(onEscape !== undefined ? { onEscape } : {}),
  });
  return <div tabIndex={-1} aria-modal="true" {...attributes} ref={dialogRef} />;
}
