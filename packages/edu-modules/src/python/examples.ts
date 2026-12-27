/**
 * Curated Diffkurs (Kl. 9/10) Python 3 starter examples & Beamer-Opt-Out helpers.
 */

export type PythonStarterExampleId = "turtle-rosette" | "function-plot" | "pixel-filter";

export interface PythonStarterExample {
  readonly id: PythonStarterExampleId;
  readonly labelDe: string;
  readonly descriptionDe: string;
  readonly source: string;
}

export const PYTHON_BEAMER_OPT_OUT_MARKER = "# nicht zeigen";

/**
 * Checks whether `# nicht zeigen` appears in lines 1–3 of a Python file (CR2-02 §3.3).
 */
export function hasPythonOptOut(source: string): boolean {
  const lines = source.replace(/\r\n?/g, "\n").split("\n").slice(0, 3);
  return lines.some((line) => line.trim().toLowerCase() === PYTHON_BEAMER_OPT_OUT_MARKER);
}

/**
 * Adds or removes `# nicht zeigen` in lines 1–3 of a Python file.
 */
export function setPythonOptOut(source: string, optOut: boolean): string {
  const normalized = source.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const idx = lines
    .slice(0, 3)
    .findIndex((line) => line.trim().toLowerCase() === PYTHON_BEAMER_OPT_OUT_MARKER);

  if (optOut) {
    if (idx >= 0) return source;
    return `${PYTHON_BEAMER_OPT_OUT_MARKER}\n${normalized}`;
  }
  if (idx >= 0) {
    lines.splice(idx, 1);
    return lines.join("\n");
  }
  return source;
}

export const PYTHON_STARTER_EXAMPLES: readonly PythonStarterExample[] = [
  {
    id: "turtle-rosette",
    labelDe: "Turtle-Blüte (werkstatt.Turtle)",
    descriptionDe: "Schleife + Funktion zeichnen eine farbige Rosette mit Reverse Source-Mapping.",
    source: `# Diffkurs Python: Geometrische Turtle-Blüte
from werkstatt import Turtle, Color

t = Turtle()
t.set_width(2.5)

colors = [
    Color.BLUE,
    Color.ORANGE,
    Color.BLUISH_GREEN,
    Color.REDDISH_PURPLE,
    Color.SKY_BLUE,
    Color.VERMILION,
]

def draw_petal(size):
    for _ in range(4):
        t.forward(size)
        t.left(90)

for i in range(12):
    t.set_color(colors[i % len(colors)])
    draw_petal(95)
    t.left(30)

print(f"Fertig! Position: ({round(t.x)}, {round(t.y)}), Richtung: {t.heading:.0f}°")
`,
  },
  {
    id: "function-plot",
    labelDe: "Funktions-Plot (werkstatt.Plot)",
    descriptionDe: "Plottet sin(x) und 0.5 * cos(2*x) in Okabe-Ito-Farben inkl. SVG-Export.",
    source: `# Diffkurs Python: Funktions-Plot ohne Matplotlib (0 MB!)
import math
from werkstatt import Plot, Color

p = Plot(title="Schwingungen", x_label="x (rad)", y_label="f(x)")
p.function(lambda x: math.sin(x), -6.28, 6.28, samples=120, label="sin(x)", color=Color.BLUE)
p.function(lambda x: 0.5 * math.cos(2 * x), -6.28, 6.28, samples=120, label="0.5·cos(2x)", color=Color.ORANGE)
svg = p.show()
print(f"Plot gerendert! SVG-Größe: {len(svg)} Zeichen")
`,
  },
  {
    id: "pixel-filter",
    labelDe: "Bildfilter (werkstatt.PixelCanvas)",
    descriptionDe: "Erzeugt einen 16×16-RGB-Farbverlauf und wandelt die rechte Hälfte in Graustufen um.",
    source: `# Diffkurs Python: 16x16 RGB-Farbverlauf + Graustufen-Filter
from werkstatt import PixelCanvas

W = 16
H = 16
img = PixelCanvas(W, H)

# 1. RGB-Farbverlauf erzeugen und rechte Hälfte in Graustufen umwandeln
for y in range(H):
    for x in range(W):
        r = int((x / (W - 1)) * 255)
        g = int((y / (H - 1)) * 255)
        b = 180
        img[x, y] = (r, g, b)
        if x >= W // 2:
            pr, pg, pb, _ = img[x, y]
            lum = int(0.299 * pr + 0.587 * pg + 0.114 * pb)
            img[x, y] = (lum, lum, lum)

img.flush()
print(f"Bildfilter fertig ({img.width}x{img.height} Pixel)")
`,
  },
];

export function createDefaultPythonSource(): string {
  return PYTHON_STARTER_EXAMPLES[0]!.source;
}
