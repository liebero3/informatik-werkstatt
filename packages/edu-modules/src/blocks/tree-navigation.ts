/** Blocks, and the open fields in empty bodies and at the end of a script. */
const STOPS = ".oide-blk-name, .oide-blk-seam[data-open=true] > .oide-blk-insert";

/**
 * Moves the focus through the program with plain arrow keys: up and down from line to line as seen
 * on screen, right into a bracket, left out of it. Works on the drawn tree, so folded scripts are
 * skipped by themselves. Returns `null` if the key has no meaning here.
 */
export function findNextStop(event: KeyboardEvent): HTMLElement | null {
  const from = event.target as HTMLElement;
  const tree = event.currentTarget as HTMLElement;
  if (
    event.defaultPrevented ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey ||
    !from.matches(".oide-blk-name, .oide-blk-insert")
  ) {
    return null;
  }
  const stops = [...tree.querySelectorAll<HTMLElement>(STOPS)];
  const isBehind = (stop: HTMLElement): boolean =>
    (from.compareDocumentPosition(stop) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
  const block = from.closest("[data-block-id]");
  switch (event.key) {
    case "ArrowDown":
      return stops.find(isBehind) ?? null;
    case "ArrowUp":
      return stops.findLast((stop) => stop !== from && !isBehind(stop)) ?? null;
    case "ArrowRight":
      return from.matches(".oide-blk-name")
        ? (block?.querySelector<HTMLElement>(
            ":scope > .oide-blk-mouth :is(.oide-blk-name, .oide-blk-seam[data-open=true] > .oide-blk-insert)",
          ) ?? null)
        : null;
    case "ArrowLeft": {
      // An insertion point lies directly in its bracket, a block one level deeper.
      const bracket = from.matches(".oide-blk-name")
        ? block?.parentElement?.closest("[data-block-id]")
        : block;
      return bracket?.querySelector<HTMLElement>(".oide-blk-name") ?? null;
    }
    default:
      return null;
  }
}
