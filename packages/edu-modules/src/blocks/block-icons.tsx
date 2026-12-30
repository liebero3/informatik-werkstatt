import type { ComponentChildren } from "preact";
import type { BlockNode } from "./ast.js";
import { assertNever } from "./selection.js";

/** Every kind has its own pictogram, so colour is never the only hint (WCAG 1.4.1). */
function getIconShapes(kind: BlockNode["kind"]): ComponentChildren {
  switch (kind) {
    case "turtle_forward":
    case "grid_move":
      return <path d="M4 12h15M13 6l6 6-6 6" />;
    case "turtle_backward":
      return <path d="M20 12H5M11 6l-6 6 6 6" />;
    case "turtle_turn_right":
    case "grid_turn_right":
      return <path d="M5 19v-6a6 6 0 0 1 6-6h8M15 3l4 4-4 4" />;
    case "turtle_turn_left":
    case "grid_turn_left":
      return <path d="M19 19v-6a6 6 0 0 0-6-6H5M9 3L5 7l4 4" />;
    case "turtle_pen":
      return <path d="M4 20l1-5L16 4l4 4L9 19zM13 7l4 4" />;
    case "turtle_color":
      return <path d="M12 3c4 5 6 8 6 11a6 6 0 0 1-12 0c0-3 2-6 6-11z" />;
    case "turtle_width":
      return (
        <>
          <path d="M4 6h16" stroke-width="1.5" />
          <path d="M4 11.5h16" stroke-width="3" />
          <path d="M4 18h16" stroke-width="5" />
        </>
      );
    case "turtle_fill":
      return <path d="M4 13l8-8 7 7-8 8zM8 3l4 4M21 16v3" />;
    case "grid_pick_up":
      return <path d="M12 14V4M7 9l5-5 5 5M4 20h16" />;
    case "grid_put_down":
      return <path d="M12 4v10M7 9l5 5 5-5M4 20h16" />;
    case "grid_mark":
      return <path d="M6 21V4M6 4h12l-3 4 3 4H6" />;
    case "grid_unmark":
      return <path d="M6 21V4M6 4h12l-3 4 3 4H6M3 3l18 18" />;
    case "repeat":
      return <path d="M19 12a7 7 0 1 1-2-5M17 2v5h-5" />;
    case "while_do":
      return (
        <>
          <path d="M20 12a8 8 0 1 1-2.3-5.6M18 2v5h-5" />
          <path d="M10 10a2 2 0 1 1 2.6 1.9c-.4.2-.6.5-.6 1.1M12 16v.01" />
        </>
      );
    case "if_else":
      return <path d="M12 3v5M12 8l-6 6v6M12 8l6 6v6M3 17l3 3 3-3M15 17l3 3 3-3" />;
    case "set_var":
      return <path d="M4 5h16v14H4zM9 10h6M9 14h6" />;
    case "change_var":
      return <path d="M4 5h16v14H4zM8 10h4M10 8v4M13 15h4" />;
    case "say":
      return <path d="M4 5h16v11h-8l-5 4v-4H4z" />;
    case "broadcast":
      return <path d="M4 10v4h3l6 4V6L7 10zM16 9a4 4 0 0 1 0 6M18.5 6.5a8 8 0 0 1 0 11" />;
    case "call_procedure":
      return (
        <path d="M4 9h4a2 2 0 1 1 4 0h8v11H4V9zM9 4h6v5" />
      );
    default:
      return assertNever(kind);
  }
}

function Pictogram({ children }: { readonly children: ComponentChildren }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2.2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  );
}

export function BlockIcon({ kind }: { readonly kind: BlockNode["kind"] }) {
  return (
    <span class="oide-blk-icon">
      <Pictogram>{getIconShapes(kind)}</Pictogram>
    </span>
  );
}

/** Sits at the lower end of a loop and points back to its start. */
export function LoopBackIcon() {
  return (
    <Pictogram>
      <path d="M20 19H10a4 4 0 0 1-4-4V5M2 9l4-4 4 4" />
    </Pictogram>
  );
}
