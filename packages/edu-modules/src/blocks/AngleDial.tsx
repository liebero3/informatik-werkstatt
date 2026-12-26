import { formatNumberDe, stepNumber } from "./block-registry.js";

/** Angles the dial stops at. The number pad and the arrow keys reach everything in between. */
export const ANGLE_STOPS = [30, 45, 60, 90, 120, 180] as const;

const RIM = 112;
const LABELS = 88;
const NEEDLE = 60;

export interface AngleDialProps {
  readonly value: number;
  readonly turn: "left" | "right";
  readonly labelDe: string;
  readonly onChange: (degrees: number) => void;
}

/** The stop closest to an angle between 0 and 360, the short way round. */
export function getNearestStop(degrees: number): number {
  const distance = (stop: number) => {
    const direct = Math.abs(degrees - stop);
    return Math.min(direct, 360 - direct);
  };
  return ANGLE_STOPS.reduce((best, stop) => (distance(stop) < distance(best) ? stop : best));
}

/**
 * Turning by hand: the dashed line is where the turtle looks now, the hand is where it looks
 * afterwards. Both follow the stage: a turtle starts looking to the right, and "rechts" turns
 * clockwise.
 */
export function AngleDial({ value, turn, labelDe, onChange }: AngleDialProps) {
  const clockwise = turn === "right" ? 1 : -1;
  const at = (degrees: number, radius: number) => {
    const angle = (degrees * clockwise * Math.PI) / 180;
    return { x: Math.cos(angle) * radius, y: Math.sin(angle) * radius };
  };

  const followPointer = (event: PointerEvent) => {
    const box = (event.currentTarget as Element).getBoundingClientRect();
    const x = event.clientX - (box.left + box.width / 2);
    const y = event.clientY - (box.top + box.height / 2);
    // Too close to the middle to tell a direction.
    if (Math.hypot(x, y) > box.width / 10) {
      const degrees = (Math.atan2(y * clockwise, x) * 180) / Math.PI;
      onChange(getNearestStop((degrees + 360) % 360));
    }
  };

  const getKeyTarget = (key: string): number | undefined => {
    switch (key) {
      case "ArrowUp":
      case "ArrowRight":
        return stepNumber(value, 1);
      case "ArrowDown":
      case "ArrowLeft":
        return stepNumber(value, -1);
      // Beyond the last stop the value stays, but the key still belongs to the dial.
      case "PageUp":
        return ANGLE_STOPS.find((stop) => stop > value) ?? value;
      case "PageDown":
        return ANGLE_STOPS.findLast((stop) => stop < value) ?? value;
      default:
        return undefined;
    }
  };
  const handleKeyDown = (event: KeyboardEvent) => {
    const next = getKeyTarget(event.key);
    if (next !== undefined) {
      event.preventDefault();
      onChange(next);
    }
  };

  const hand = at(value, NEEDLE);
  // Whole turns do not show, except that 360 is not the same as 0.
  const sweep = value % 360 || (value === 0 ? 0 : 359.9);
  const from = at(0, 40);
  const to = at(sweep, 40);
  const isLargeArc = Math.abs(sweep) > 180;
  const isClockwise = sweep * clockwise > 0;
  return (
    <div
      class="oide-blk-dial"
      role="slider"
      tabIndex={0}
      aria-label={`Winkelscheibe: ${labelDe}`}
      aria-valuemin={Math.min(0, value)}
      aria-valuemax={Math.max(360, value)}
      aria-valuenow={value}
      aria-valuetext={`${formatNumberDe(value)} Grad nach ${turn === "right" ? "rechts" : "links"}`}
      onKeyDown={handleKeyDown}
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId);
        followPointer(event);
      }}
      onPointerMove={(event) => {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          followPointer(event);
        }
      }}
    >
      <svg viewBox="-120 -120 240 240" aria-hidden="true" focusable="false">
        <circle class="oide-blk-dial-face" r={RIM} />
        {sweep !== 0 ? (
          <path
            class="oide-blk-dial-sweep"
            d={`M0 0L${from.x} ${from.y}A40 40 0 ${isLargeArc ? 1 : 0} ${isClockwise ? 1 : 0} ${to.x} ${to.y}Z`}
          />
        ) : null}
        <path class="oide-blk-dial-start" d={`M0 0H${RIM}`} />
        {ANGLE_STOPS.map((stop) => {
          const outer = at(stop, RIM);
          const inner = at(stop, RIM - 7);
          const label = at(stop, LABELS);
          return (
            <g key={stop} data-current={stop === value}>
              <path d={`M${inner.x} ${inner.y}L${outer.x} ${outer.y}`} />
              <text x={label.x} y={label.y}>
                {stop}
              </text>
            </g>
          );
        })}
        <path class="oide-blk-dial-hand" d={`M0 0L${hand.x} ${hand.y}`} />
        <circle class="oide-blk-dial-knob" cx={hand.x} cy={hand.y} r="9" />
        <path class="oide-blk-dial-turtle" d="M14 0L-9 9L-4 0L-9 -9Z" />
      </svg>
    </div>
  );
}
